/// <reference types="vite/client" />

interface Window {
    __opencodeDebug?: typeof import('./lib/debug').debugUtils;
}
