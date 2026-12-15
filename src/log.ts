import { environment } from './environment.js';

export const DEBUG = environment.DEBUG;

export const debug = (...args: unknown[]): void => {
    if (DEBUG) console.log('[debug]', ...args);
};

// Proxy URLs carry their credentials inline, and connection errors can quote them.
export const redact = (text: string): string => text.replace(/\/\/[^/@\s]*@/g, '//***@');
