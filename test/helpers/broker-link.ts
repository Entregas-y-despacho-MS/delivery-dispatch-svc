import { connect, createServer, type Socket } from 'node:net';

/** The network between Dispatch and the broker, which the suite can cut and restore. */
export class BrokerLink {
    private readonly sockets = new Set<Socket>();
    private readonly server = createServer((client) => {
        const upstream = connect(this.upstream.port, this.upstream.host);
        for (const [socket, other] of [[client, upstream], [upstream, client]] as const) {
            this.sockets.add(socket);
            socket.on('error', () => other.destroy());
            socket.on('close', () => { this.sockets.delete(socket); other.destroy(); });
        }
        client.pipe(upstream);
        upstream.pipe(client);
    });
    private port = 0;

    constructor(private readonly upstream: { host: string; port: number }) {}

    get address(): string {
        return `127.0.0.1:${this.port}`;
    }

    async up(): Promise<void> {
        if (this.server.listening) return;
        await new Promise<void>((done) => this.server.listen(this.port, '127.0.0.1', done));
        this.port = (this.server.address() as { port: number }).port;
    }

    /** Refuses new connections and drops the open ones. */
    async down(): Promise<void> {
        if (!this.server.listening) return;
        const closed = new Promise<void>((done) => this.server.close(() => done()));
        for (const socket of this.sockets) socket.destroy();
        await closed;
    }
}
