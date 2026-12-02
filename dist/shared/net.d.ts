import type { Server as NetServer } from "node:net";
export declare function isLoopbackHost(host: string | undefined): boolean;
export declare function listenPrivateUnixSocket(server: NetServer, path: string, onListening: () => void, backlog?: number): void;
