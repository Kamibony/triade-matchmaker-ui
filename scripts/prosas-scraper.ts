import * as fs from 'fs';
import * as path from 'path';
import { chromium } from 'playwright-extra';
import stealth from 'puppeteer-extra-plugin-stealth';
import { getBrasiliaIsoDate, isRawEditalTitleSuitableForNgos } from '../src/lib/edital-filters';

function formatGoogleDriveUrl(url: string) {
    if (!url || typeof url !== 'string') return url;
    const driveMatch = url.match(/drive\.google\.com\/file\/d\/([a-zA-Z0-9_-]+)/);
    if (driveMatch) {
        return `https://drive.google.com/uc?export=download&id=${driveMatch[1]}`;
    }
    return url;
}

function isPdfLikeUrl(url: string): boolean {
    if (!url || typeof url !== 'string') return false;
    const lower = url.toLowerCase();
    return lower.endsWith('.pdf') || lower.includes('.pdf?') || lower.includes('drive.google.com/uc?export=download');
}

function normalizeIsoDate(raw?: string | null): string | null {
    const val = String(raw || '').trim();
    if (!val) return null;
    const isoMatch = val.match(/^(\d{4}-\d{2}-\d{2})/);
    if (isoMatch) return isoMatch[1];
    const brMatch = val.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
    if (brMatch) return `${brMatch[3]}-${brMatch[2]}-${brMatch[1]}`;
    return null;
}

function scorePdfCandidate(href: string, linkText: string): number {
    const combined = `${(linkText || '').toLowerCase()} ${href.toLowerCase()}`
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '');

    let score = 0;

    // Strong positive signals for actual grant call PDFs / amendments
    if (combined.includes('retifica') || combined.includes('prorroga')) score += 110;
    if (combined.includes('edital')) score += 100;
    if (combined.includes('chamamento')) score += 95;
    if (combined.includes('regulamento')) score += 90;
    if (combined.includes('selecao') || combined.includes('fomento')) score += 75;
    if (combined.includes('termo_de_referencia') || combined.includes('termo-de-referencia') || combined.includes('termo de referencia')) score += 65;
    if (combined.includes('documento') || combined.includes('regras') || combined.includes('complementares')) score += 55;
    if (href.toLowerCase().includes('prosas-prod') || href.toLowerCase().includes('objectstorage')) score += 50;

    // Hard negative signals for clearly unrelated documents (even if button says 'edital')
    const hardJunkKeywords = [
        'iptu', 'isencao', 'requerimento', 'certidao', 'comprovante', 'curriculo',
        'privacidade', 'privacy', 'lgpd', 'cookie',
        'termo-de-uso', 'termo_de_uso', 'termo de uso', 'terms-of-use',
        'politica-de-privacidade', 'politica_de_privacidade', 'politica de privacidade',
        'manual', 'tutorial', 'cartilha', 'constituicao',
        'carta-de-servico', 'carta_de_servico', 'carta de servico', 'csc.pdf',
        'budget_guidelines', 'require_login',
        'resultado-final', 'resultado_final', 'resultado final',
        'resultado-preliminar', 'resultado_preliminar', 'resultado preliminar',
        'lista-dos-selecionados', 'lista_dos_selecionados', 'lista dos selecionados',
        'lista-de-selecionados', 'lista_de_selecionados', 'lista de selecionados',
        'lista-de-aprovados', 'lista_de_aprovados', 'lista de aprovados',
        'lista-de-habilitados', 'lista_de_habilitados', 'relacao-de-habilitados',
        'ata-de-reuniao', 'ata_de_reuniao', 'relatorio-anual', 'relatorio_anual'
    ];
    if (hardJunkKeywords.some(kw => combined.includes(kw))) {
        score -= 350;
    }

    // Soft negative signals for municipal boilerplate / legal acts
    const softJunkKeywords = ['diario-oficial', 'diario_oficial', 'diario oficial', 'estatuto', 'decreto', 'portaria', 'nota-tecnica', 'prestacao-de-contas', 'prestacao_de_contas'];
    if (softJunkKeywords.some(kw => combined.includes(kw))) {
        score -= 140;
    }

    // Mild penalty for annexes/forms so main edital wins first
    const annexKeywords = ['anexo', 'modelo', 'planilha', 'formulario', 'declaracao', 'checklist', 'ficha'];
    if (annexKeywords.some(kw => combined.includes(kw))) {
        score -= 45;
    }

    return score;
}

function pickBestPdfLink(links: { href: string; text: string }[]): string | null {
    let bestHref: string | null = null;
    let bestScore = -Infinity;

    for (const link of links) {
        const href = formatGoogleDriveUrl((link.href || '').trim());
        if (!isPdfLikeUrl(href)) continue;

        const score = scorePdfCandidate(href, link.text || '');
        if (score > bestScore) {
            bestScore = score;
            bestHref = href;
        }
    }

    // Reject obviously unrelated municipal/policy/manual documents
    if (bestHref && bestScore < -60) {
        return null;
    }
    return bestHref;
}

async function loginOnProdutosIfNeeded(workerPage: any, username: string, password: string) {
    return await workerPage.evaluate(async ({ u, p }: { u: string, p: string }) => {
        let emailInput: HTMLInputElement | null = null;
        let passInput: HTMLInputElement | null = null;
        let submitBtn: HTMLButtonElement | HTMLInputElement | null = null;

        const queue: (Document | ShadowRoot | Element)[] = [document];
        const visited: any[] = [];

        while (queue.length > 0) {
            const root = queue.shift();
            if (!root) continue;

            const children = root.querySelectorAll('*');
            for (let i = 0; i < children.length; i++) {
                const child = children[i];
                if (child.shadowRoot && !visited.includes(child.shadowRoot)) {
                    visited.push(child.shadowRoot);
                    queue.push(child.shadowRoot);
                }

                if (child.tagName === 'INPUT') {
                    const type = child.getAttribute('type');
                    const name = (child.getAttribute('name') || '').toLowerCase();
                    const id = (child.id || '').toLowerCase();
                    const placeholder = (child.getAttribute('placeholder') || '').toLowerCase();

                    if (!emailInput && (type === 'email' || name.includes('email') || name.includes('login') || name.includes('username') || id.includes('email') || id.includes('login') || id.includes('username') || placeholder.includes('mail') || placeholder.includes('login') || placeholder.includes('usuário'))) {
                        emailInput = child as HTMLInputElement;
                    } else if (!passInput && type === 'password') {
                        passInput = child as HTMLInputElement;
                    } else if (!submitBtn && type === 'submit') {
                        submitBtn = child as HTMLInputElement;
                    }
                } else if (!submitBtn && child.tagName === 'BUTTON') {
                    if (child.getAttribute('type') === 'submit') {
                        submitBtn = child as HTMLButtonElement;
                    }
                }
            }
        }

        if (emailInput && passInput && submitBtn) {
            emailInput.value = u;
            passInput.value = p;
            emailInput.dispatchEvent(new Event('input', { bubbles: true }));
            emailInput.dispatchEvent(new Event('change', { bubbles: true }));
            passInput.dispatchEvent(new Event('input', { bubbles: true }));
            passInput.dispatchEvent(new Event('change', { bubbles: true }));
            submitBtn.click();
            return true;
        }
        return false;
    }, { u: username, p: password });
}

async function capturePdfFromButton(page: any, context: any): Promise<string | null> {
    let newPage: any = null;
    let targetPage: any = page;
    let interceptedUrl: string | null = null;
    let resolvedUrl: string = '';

    try {
        // Set up request interception on the main page to catch same-tab navigation
        await page.route('**/*', (route: any, request: any) => {
            if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
                interceptedUrl = request.url();
                route.abort(); // Prevent the main page from navigating away
            } else {
                route.continue();
            }
        });

        // Wait slightly longer so SPA/Web Components finish rendering
        await page.waitForTimeout(3500);

        // Find the "Acessar" or "Inscreva-se" button via DOM and Shadow DOM
        const buttonInfo = await page.evaluate(() => {
            const queue: (Document | ShadowRoot | Element)[] = [document];
            const visited: any[] = [];

            while (queue.length > 0) {
                const root = queue.shift();
                if (!root) continue;

                const els = root.querySelectorAll('*');
                for (let i = 0; i < els.length; i++) {
                    const el = els[i];
                    if (el.shadowRoot && !visited.includes(el.shadowRoot)) {
                        visited.push(el.shadowRoot);
                        queue.push(el.shadowRoot);
                    }
                    if (el.tagName === 'BUTTON' || el.tagName === 'A') {
                        const txt = (el.textContent || '').toLowerCase().trim();
                        if (['acessar', 'inscreva-se', 'acessar edital', 'baixar edital', 'ver edital', 'abrir edital'].includes(txt)) {
                            if (el.tagName === 'A') {
                                const a = el as HTMLAnchorElement;
                                const href = a.href || a.getAttribute('href');
                                if (href && !href.startsWith('javascript:') && !href.startsWith('#')) {
                                     return { found: true, isAnchor: true, href: href, html: el.outerHTML };
                                }
                            }
                            return { found: true, isAnchor: false, href: null, html: el.outerHTML };
                        }
                    }
                }
            }
            return null;
        });

        const btnSelector = await page.evaluateHandle(() => {
            const queue: (Document | ShadowRoot | Element)[] = [document];
            const visited: any[] = [];

            while (queue.length > 0) {
                const root = queue.shift();
                if (!root) continue;

                const els = root.querySelectorAll('*');
                for (let i = 0; i < els.length; i++) {
                    const el = els[i];
                    if (el.shadowRoot && !visited.includes(el.shadowRoot)) {
                        visited.push(el.shadowRoot);
                        queue.push(el.shadowRoot);
                    }
                    if (el.tagName === 'BUTTON' || el.tagName === 'A') {
                        const txt = (el.textContent || '').toLowerCase().trim();
                        if (['acessar', 'inscreva-se', 'acessar edital', 'baixar edital', 'ver edital', 'abrir edital'].includes(txt)) {
                            return el;
                        }
                    }
                }
            }
            return null;
        });

        const isBtnFound = await page.evaluate((btn: any) => btn !== null, btnSelector);
        if (buttonInfo?.isAnchor && buttonInfo.href) {
            let directHref = formatGoogleDriveUrl(buttonInfo.href);
            if (isPdfLikeUrl(directHref)) {
                 return scorePdfCandidate(directHref, 'acessar edital') >= -60 ? directHref : null;
            } else {
                 try {
                     newPage = await context.newPage();
                     await newPage.goto(directHref, { waitUntil: 'networkidle', timeout: 15000 });
                     targetPage = newPage;
                     resolvedUrl = targetPage.url();
                     interceptedUrl = resolvedUrl;
                 } catch (e) {}
            }
        } else if (isBtnFound) {
            // CRITICAL: Listen on THIS page's 'popup' event (NOT shared context.waitForEvent('page'))
            // to prevent concurrent workers from stealing each other's opened tabs/PDFs!
            const popupPromise = page.waitForEvent('popup', { timeout: 5000 }).catch(() => null);
            const downloadPromise = page.waitForEvent('download', { timeout: 5000 }).catch(() => null);

            try {
                await Promise.all([
                    page.waitForNavigation({ waitUntil: 'networkidle', timeout: 5000 }).catch(() => {}),
                    btnSelector.evaluate((btn: any) => btn.click())
                ]);
            } catch (e) {}

            await page.waitForTimeout(2000);

            newPage = await popupPromise;

            const download = await downloadPromise;
            if (download) {
                const dlUrl = download.url();
                return scorePdfCandidate(dlUrl, 'download edital') >= -60 ? dlUrl : null;
            }

            resolvedUrl = targetPage.url();
        } else {
            const button = page.locator('text="Acessar"').or(page.locator('text="Inscreva-se"')).first();
            const count = await button.count();
            if (count === 0) return null;

            const popupPromise = page.waitForEvent('popup', { timeout: 5000 }).catch(() => null);
            const downloadPromise = page.waitForEvent('download', { timeout: 5000 }).catch(() => null);
            await button.click({ timeout: 5000 }).catch(() => null);
            await page.waitForTimeout(2000);

            newPage = await popupPromise;

            const download = await downloadPromise;
            if (download) {
                const dlUrl = download.url();
                return scorePdfCandidate(dlUrl, 'download edital') >= -60 ? dlUrl : null;
            }
        }

        if (!resolvedUrl) {
            resolvedUrl = interceptedUrl || page.url();
        }

        if (newPage) {
            targetPage = newPage;
            await targetPage.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
            resolvedUrl = targetPage.url();
        } else if (interceptedUrl) {
            interceptedUrl = formatGoogleDriveUrl(interceptedUrl);
            if (isPdfLikeUrl(interceptedUrl)) {
                 return scorePdfCandidate(interceptedUrl, 'acessar edital') >= -60 ? interceptedUrl : null;
            } else {
                 try {
                     newPage = await context.newPage();
                     await newPage.goto(interceptedUrl, { waitUntil: 'networkidle', timeout: 15000 });
                     targetPage = newPage;
                     resolvedUrl = targetPage.url();
                 } catch (e) {
                     return null;
                 }
            }
        } else {
           return null;
        }

        // Scenario A: Direct PDF
        resolvedUrl = formatGoogleDriveUrl(resolvedUrl);
        if (isPdfLikeUrl(resolvedUrl)) {
            return scorePdfCandidate(resolvedUrl, 'acessar edital') >= -60 ? resolvedUrl : null;
        }

        // Scenario B: HTML Landing Page -> Deep Hunter
        const rawLinks = await targetPage.evaluate(() => {
            const links = Array.from(document.querySelectorAll('a'));
            const extractedLinks: { href: string, text: string }[] = [];
            for (let i = 0; i < links.length; i++) {
                const link = links[i];
                extractedLinks.push({
                    href: link.href || link.getAttribute('href') || '',
                    text: (link.textContent || '').toLowerCase()
                });
            }
            return extractedLinks;
        });

        return pickBestPdfLink(rawLinks);

    } catch (e: any) {
        console.warn("[capturePdfFromButton] Error capturing PDF:", e.message);
        return null;
    } finally {
        try { await page.unroute('**/*'); } catch(e) {}
        if (newPage) {
            try { await newPage.close(); } catch (e) {}
        }
    }
}

async function extractCleanPageText(workerPage: any): Promise<string> {
    const raw = await workerPage.evaluate(() => {
        let text = '';
        const queue: Node[] = [document.body];
        const visited = new Set<Node>();

        while (queue.length > 0) {
            const node = queue.shift();
            if (!node || visited.has(node)) continue;
            visited.add(node);

            if (node.nodeType === Node.TEXT_NODE) {
                const content = (node.nodeValue || '').trim();
                if (content) {
                    text += content + ' ';
                }
            } else if (node.nodeType === Node.ELEMENT_NODE) {
                const el = node as Element;
                const tag = el.tagName.toLowerCase();
                // Skip navigation, header, footer, scripts, and SVG boilerplate
                if (['script', 'style', 'noscript', 'svg', 'header', 'nav', 'footer'].includes(tag)) {
                    continue;
                }

                if (el.shadowRoot) {
                    if (!visited.has(el.shadowRoot)) {
                         queue.push(el.shadowRoot);
                    }
                }

                const childNodes = el.childNodes;
                for (let i = 0; i < childNodes.length; i++) {
                    queue.push(childNodes[i]);
                }
            } else if (node.nodeType === Node.DOCUMENT_FRAGMENT_NODE) {
                 const childNodes = node.childNodes;
                 for (let i = 0; i < childNodes.length; i++) {
                     queue.push(childNodes[i]);
                 }
            }
        }
        return text.replace(/\s+/g, ' ').trim();
    });

    // Strip residual Prosas navigation shell phrases before measuring meaningful text length
    return String(raw || '')
        .replace(/\b(Política de Privacidade|Termos de Uso|Central de Ajuda|Sobre o Prosas|Todos os direitos reservados)\b/gi, '')
        .replace(/\s+/g, ' ')
        .trim();
}


async function runStandaloneScraper() {
    const username = process.env.PROSAS_USERNAME;
    const password = process.env.PROSAS_PASSWORD;

    if (!username || !password) {
        throw new Error("[StandaloneProsasScraper] PROSAS_USERNAME or PROSAS_PASSWORD environment variables are not set.");
    }

    const todayBrt = getBrasiliaIsoDate(0);
    chromium.use(stealth());
    let browser: any;
    let context: any;

    try {
        browser = await chromium.launch({ headless: true, args: ['--disable-dev-shm-usage'] });
        context = await browser.newContext();
        const page = await context.newPage();

        await page.goto('https://prosas.com.br/users/sign_in', { waitUntil: 'networkidle', timeout: 60000 });
        await page.locator('#user_email').last().waitFor({ state: 'visible', timeout: 30000 });
        await page.locator('#user_email').last().fill(username);
        await page.locator('#user_password').last().fill(password);
        await page.locator('input[type="submit"][name="commit"]').last().click();

        await page.waitForLoadState('networkidle');
        await page.waitForTimeout(5000);

        if (page.url().includes('/users/sign_in')) {
            throw new Error("[StandaloneProsasScraper] Failed to navigate past login page.");
        }

        await page.goto('https://produtos.prosas.com.br/editais', { waitUntil: 'networkidle', timeout: 60000 }).catch(() => {});
        await page.waitForTimeout(3000);

        await loginOnProdutosIfNeeded(page, username, password);
        await page.waitForTimeout(3000);

        const allItems: any[] = [];
        const existingDataMap = new Map<string, any>();
        const archivedDataMap = new Map<string, any>();
        const outPath = path.join(process.cwd(), 'src', 'data', 'editais_prosas.json');
        const archivePath = path.join(process.cwd(), 'src', 'data', 'editais_historico.json');

        try {
            if (fs.existsSync(outPath)) {
                const existingData = JSON.parse(fs.readFileSync(outPath, 'utf-8'));
                if (Array.isArray(existingData)) {
                    existingData.forEach(item => existingDataMap.set(String(item.id), item));
                }
            }
        } catch (e) {
            console.warn("[StandaloneProsasScraper] Failed to load existing data, starting fresh.");
        }

        try {
            if (fs.existsSync(archivePath)) {
                const archivedData = JSON.parse(fs.readFileSync(archivePath, 'utf-8'));
                if (Array.isArray(archivedData)) {
                    archivedData.forEach(item => archivedDataMap.set(String(item.id), item));
                }
            }
        } catch (e) {
            console.warn("[StandaloneProsasScraper] Failed to load editais_historico.json for anti-zombie filtering.");
        }

        let currentPage = 1;
        const maxPages = 50;
        let hasMore = true;
        const seenUrls = new Set<string>();

        const waitNextApiResponse = () => page.waitForResponse(
            (response: any) => {
                const url = response.url();
                return url.includes('selecao/api/v2/third_party/oportunidades/inscricoes_abertas') &&
                       response.request().method() === 'GET' &&
                       !seenUrls.has(url);
            },
            { timeout: 30000 }
        ).then(async (res: any) => {
            if (!res.ok()) {
                if (res.status() === 403) throw new Error("403_FORBIDDEN");
                throw new Error(`API returned HTTP ${res.status()}`);
            }
            seenUrls.add(res.url());
            return res.json();
        });

        let apiPromise = waitNextApiResponse();
        await page.goto('https://prosas.com.br/editais', { waitUntil: 'networkidle', timeout: 60000 });

        while (currentPage <= maxPages && hasMore) {
            try {
                const data = await apiPromise;
                const items = data.data || [];
                if (items.length === 0) {
                    hasMore = false;
                    break;
                }

                if (allItems.length > 0 && JSON.stringify(allItems.slice(-items.length)) === JSON.stringify(items)) {
                    hasMore = false;
                    break;
                }

                allItems.push(...items);
                await page.waitForTimeout(1000);
                const nextApiPromise = waitNextApiResponse();

                const nextClicked = await page.evaluate(() => {
                    const component = document.querySelector('prosas-listagem-editais');
                    if (component && component.shadowRoot) {
                        const buttons = component.shadowRoot.querySelectorAll('button');
                        const matchingButtons = [];
                        for (let i = 0; i < buttons.length; i++) {
                            const btn = buttons[i];
                            if (btn.querySelector('svg') &&
                                btn.innerHTML.includes('M.29.71a.996.996 0 0 0 0 1.41L4.17 6 .29 9.88') &&
                                !btn.disabled) {
                                matchingButtons.push(btn);
                            }
                        }

                        if (matchingButtons.length > 0) {
                            const nextBtn = matchingButtons[matchingButtons.length - 1] as HTMLElement;
                            nextBtn.click();
                            return true;
                        }
                    }
                    return false;
                });

                if (nextClicked) {
                    apiPromise = nextApiPromise;
                    currentPage++;
                    await page.waitForTimeout(1000);
                } else {
                    nextApiPromise.catch(() => {});
                    hasMore = false;
                }
            } catch (e: any) {
                hasMore = false;
                break;
            }
        }

        const masterMap = new Map<string, any>(existingDataMap);
        let skippedZombies = 0;
        let skippedHardNoise = 0;

        allItems.forEach(item => {
            const idKey = String(item.id);
            const existing = masterMap.get(idKey);
            const archived = archivedDataMap.get(idKey);

            const attrs = item.attributes || {};
            const apiFim = normalizeIsoDate(attrs.data_fim);
            const cleanAttributes = {
                nome: attrs.nome,
                // Preserve existing data_fim when Prosas API omits it on subsequent refreshes
                data_fim: attrs.data_fim || existing?.attributes?.data_fim || undefined,
                data_inicio: attrs.data_inicio || existing?.attributes?.data_inicio || undefined,
                valor_total: attrs.valor_total ?? existing?.attributes?.valor_total,
                patrocinador: attrs.patrocinador || existing?.attributes?.patrocinador,
                locais: attrs.locais || existing?.attributes?.locais,
                areas_interesse: attrs.areas_interesse || existing?.attributes?.areas_interesse,
                'e_central?': attrs['e_central?'] ?? existing?.attributes?.['e_central?']
            };

            const forceRescrape = process.env.FORCE_RESCRAPE === 'true';

            // Anti-zombie guard: do not resurrect archived items unless genuinely extended into the future
            if (!existing && archived) {
                const archivedReason = archived.archived_reason || '';
                const archivedPrazo = normalizeIsoDate(
                    archived.deep_metadata?.prazo_de_inscricao || archived.attributes?.data_fim
                );
                const genuinelyExtended = Boolean(
                    apiFim &&
                    apiFim > todayBrt &&
                    (!archivedPrazo || apiFim > archivedPrazo) &&
                    archivedReason !== 'HARD_NOISE' &&
                    archived.pipeline_status !== 'FAILED_PERMANENTLY'
                );
                if (!genuinelyExtended) {
                    skippedZombies++;
                    return;
                }
            }

            // Early hard-noise filter for new items before spending Playwright/Gemini budget
            if (!existing && !isRawEditalTitleSuitableForNgos({ attributes: cleanAttributes })) {
                skippedHardNoise++;
                return;
            }

            if (existing) {
                const syncedDeepMetadata = forceRescrape
                    ? undefined
                    : existing.deep_metadata
                      ? { ...existing.deep_metadata }
                      : undefined;

                if (syncedDeepMetadata) {
                    const existingPrazo = normalizeIsoDate(syncedDeepMetadata.prazo_de_inscricao);
                    if (apiFim && (!existingPrazo || apiFim > existingPrazo)) {
                        syncedDeepMetadata.prazo_de_inscricao = apiFim;
                    }
                }

                const merged = {
                    ...item,
                    attributes: cleanAttributes,
                    deep_metadata: syncedDeepMetadata,
                    pdf_link: forceRescrape ? undefined : existing.pdf_link,
                    full_text: forceRescrape ? undefined : existing.full_text,
                    retry_count: forceRescrape ? undefined : existing.retry_count,
                    last_error: forceRescrape ? undefined : (existing.pipeline_status === 'COMPLETED' ? undefined : existing.last_error),
                    public_url: existing.public_url || item.public_url,
                    pipeline_status: forceRescrape ? 'NEW_FROM_API' : existing.pipeline_status || 'NEW_FROM_API'
                };

                masterMap.set(idKey, {
                    id: merged.id,
                    source_portal: existing.source_portal,
                    attributes: merged.attributes,
                    public_url: merged.public_url,
                    pdf_link: merged.pdf_link,
                    full_text: merged.full_text,
                    deep_metadata: merged.deep_metadata,
                    retry_count: merged.retry_count,
                    last_error: merged.last_error,
                    pipeline_status: merged.pipeline_status
                });
            } else {
                masterMap.set(idKey, {
                    id: item.id,
                    attributes: cleanAttributes,
                    public_url: item.public_url,
                    pdf_link: item.pdf_link,
                    full_text: item.full_text,
                    deep_metadata: item.deep_metadata,
                    retry_count: item.retry_count,
                    last_error: item.last_error,
                    pipeline_status: 'NEW_FROM_API'
                });
            }
        });

        console.log(`[StandaloneProsasScraper] API fetched: ${allItems.length} | Skipped archived zombies: ${skippedZombies} | Skipped hard-noise: ${skippedHardNoise}`);

        let deduplicatedItems = Array.from(masterMap.values());

        const maxDeepScrape = process.env.MAX_DEEP_SCRAPE ? parseInt(process.env.MAX_DEEP_SCRAPE, 10) : 450;
        const forceRescrape = process.env.FORCE_RESCRAPE === 'true';
        const eligibleItems = deduplicatedItems
            .filter(item => {
                const idStr = String(item.id || '');
                const isExternalSource =
                    (item.source_portal && item.source_portal !== 'Prosas') ||
                    idStr.startsWith('pncp_') ||
                    idStr.startsWith('mapas_') ||
                    idStr.startsWith('fund_');
                if (isExternalSource) return false;
                return forceRescrape || (item.pipeline_status !== 'COMPLETED' && item.pipeline_status !== 'FAILED_PERMANENTLY' && item.pipeline_status !== 'PENDING_EXTRACTION');
            })
            .sort((a, b) => {
                const retryDiff = (a.retry_count || 0) - (b.retry_count || 0);
                if (retryDiff !== 0) return retryDiff;
                return (Number(b.id) || 0) - (Number(a.id) || 0);
            });
        const itemsToDeepScrape = eligibleItems.slice(0, maxDeepScrape);

        const concurrency = 2;
        let processedCount = 0;

        const chunkSize = 50;
        for (let i = 0; i < itemsToDeepScrape.length; i += chunkSize) {
            const chunk = itemsToDeepScrape.slice(i, i + chunkSize);

            try {
                const queue = [...chunk];

                await Promise.all(
                    Array.from({ length: concurrency }).map(async () => {
                        while (queue.length > 0) {
                            const item = queue.shift();

                            if (!item) break;

                            const isCentral = item.attributes && item.attributes['e_central?'] === true;
                            const detailUrl = isCentral
                                ? `https://produtos.prosas.com.br/editais/edital?edital_id=${item.id}`
                                : `https://prosas.com.br/editais/${item.id}`;

                            let workerPage: any = null;
                            try {
                                workerPage = await context.newPage();
                                workerPage.on('dialog', async (dialog: any) => { await dialog.dismiss().catch(() => {}); });
                                await workerPage.goto(detailUrl, { waitUntil: 'networkidle', timeout: 60000 });
                                await workerPage.waitForTimeout(2000).catch(() => {});

                                let pageText = await extractCleanPageText(workerPage);

                                if (pageText.includes("Você precisa se logar") || pageText.includes("You need to sign in or sign up")) {
                                    console.warn(`[StandaloneProsasScraper] Hit login wall on ${detailUrl}. Attempting to login.`);
                                    const username = process.env.PROSAS_USERNAME;
                                    const password = process.env.PROSAS_PASSWORD;

                                    if (username && password) {
                                        const loginSuccess = await loginOnProdutosIfNeeded(workerPage, username, password);

                                        if (loginSuccess) {
                                            await workerPage.waitForTimeout(5000).catch(() => {});
                                            pageText = await extractCleanPageText(workerPage);
                                        }
                                    }

                                    if (pageText.includes("Você precisa se logar") || pageText.includes("You need to sign in or sign up")) {
                                        console.warn(`[StandaloneProsasScraper] Hit login wall on ${detailUrl}. Bailing out.`);
                                        throw new Error("Hit login wall - skipping to prevent poisoning data.");
                                    }
                                }

                                let smartPdf = await capturePdfFromButton(workerPage, context);

                                const rawWorkerLinks = await workerPage.evaluate(() => {
                                    const allLinks: { href: string, text: string }[] = [];
                                    const queue: (Document | ShadowRoot)[] = [document];
                                    const visited = new Set<Node>();

                                    while (queue.length > 0) {
                                        const root = queue.shift();
                                        if (!root || visited.has(root)) continue;
                                        visited.add(root);

                                        const allElements = root.querySelectorAll('*');
                                        for (let i = 0; i < allElements.length; i++) {
                                            const el = allElements[i];
                                            if (el.tagName === 'A') {
                                                const a = el as HTMLAnchorElement;
                                                allLinks.push({
                                                    href: a.href || a.getAttribute('href') || '',
                                                    text: (a.textContent || '').toLowerCase().trim()
                                                });
                                            } else if (el.tagName === 'IFRAME' || el.tagName === 'EMBED') {
                                                const src = el.getAttribute('src') || '';
                                                if (src) {
                                                    allLinks.push({ href: src, text: 'edital embedded pdf' });
                                                }
                                            }
                                            if (el.shadowRoot && !visited.has(el.shadowRoot)) {
                                                queue.push(el.shadowRoot);
                                            }
                                        }
                                    }
                                    return allLinks;
                                });

                                const workerCandidates = [
                                    ...(smartPdf ? [{ href: smartPdf, text: 'acessar edital' }] : []),
                                    ...rawWorkerLinks
                                ];
                                const finalPdfLink = pickBestPdfLink(workerCandidates);
                                item.pdf_link = finalPdfLink || undefined;

                                if (pageText.length > 15000) pageText = pageText.substring(0, 15000);
                                item.full_text = pageText;
                                item.public_url = detailUrl;

                                if (!item.pdf_link && (!item.full_text || item.full_text.length < 300)) {
                                     item.pipeline_status = 'FAILED_PERMANENTLY';
                                     item.last_error = "No PDF found and insufficient text";
                                } else {
                                     item.pipeline_status = 'PENDING_EXTRACTION';
                                     item.last_error = undefined;
                                     // Preserve retry_count unless explicitly forcing a full rescrape
                                     if (forceRescrape) item.retry_count = undefined;
                                }

                            } catch (err: any) {
                                console.error(`[StandaloneProsasScraper] Failed to deep scrape ${detailUrl}: ${err.message}`);
                                item.retry_count = (item.retry_count || 0) + 1;
                                item.last_error = err.message;
                                if (item.retry_count >= 4) {
                                    item.pipeline_status = 'FAILED_PERMANENTLY';
                                }
                            } finally {
                                if (workerPage) {
                                    try { await workerPage.close(); } catch (e) {}
                                }
                            }

                            processedCount++;
                            console.log(`[Scraper] (${processedCount}/${itemsToDeepScrape.length}) ${detailUrl} -> Status: ${item.pipeline_status} | PDF: ${item.pdf_link || 'None'}`);
                            if (processedCount % 20 === 0) {
                                fs.writeFileSync(outPath, JSON.stringify(deduplicatedItems, null, 2));
                            }
                        }
                    })
                );
            } catch (err: any) {
                console.error(`[StandaloneProsasScraper] Error processing chunk: ${err.message}`);
            }
        }

        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, JSON.stringify(deduplicatedItems, null, 2));

    } finally {
        if (context) {
            try { await context.close(); } catch (e) {}
        }
        if (browser) {
            try { await browser.close(); } catch (e) {}
        }
    }
}

runStandaloneScraper().catch((err) => {
    console.error("[StandaloneProsasScraper] Fatal error:", err);
    process.exit(1);
});
