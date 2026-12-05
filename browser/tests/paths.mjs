import {fileURLToPath} from 'node:url';

export const defaultSite = fileURLToPath(new URL('../../.web-build/site/', import.meta.url));
