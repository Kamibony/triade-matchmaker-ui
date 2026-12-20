import type { PageServerLoad } from './$types';
import { fetchQualifiedOscs } from '$lib/server/diagnostico-sheet';

export const load: PageServerLoad = async () => {
  const { records, error } = await fetchQualifiedOscs();
  return {
    records,
    error
  };
};
