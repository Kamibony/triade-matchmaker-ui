declare global {
  namespace App {
    interface Locals {
      authenticated: boolean;
      authMethod: 'cookie' | 'bearer' | null;
    }
  }
}

export {};
