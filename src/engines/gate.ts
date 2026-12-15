export class Busy extends Error {
    constructor(name: string) {
        super(`${name}: too many requests waiting`);
        this.name = 'Busy';
    }
}

// Runs at most `limit` calls at once and queues up to `queue` more, FIFO. Past that a call
// is refused rather than left waiting on a backlog that only grows.
export const createGate = (name: string, limit: number, queue: number) => {
    let active = 0;
    const waiting: (() => void)[] = [];
    const release = () => {
        const next = waiting.shift();
        // A waiter inherits the slot, so `active` only drops when nobody wants it.
        if (next) next();
        else active--;
    };

    return async <T>(fn: () => Promise<T>): Promise<T> => {
        if (active < limit) active++;
        else if (waiting.length >= queue) throw new Busy(name);
        else await new Promise<void>(resolve => waiting.push(resolve));
        try {
            return await fn();
        } finally {
            release();
        }
    };
};
