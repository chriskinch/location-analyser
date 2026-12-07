import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync, spawn } from 'child_process';
import fs from 'fs';
import http from 'http';
import net from 'net';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.join(__dirname, '..');
const FIXTURE = path.join(__dirname, 'fixtures', 'timeline.test.json');

// Compile the server once per run so these tests exercise the current source, not a stale dist/.
const BUILD = fs.mkdtempSync(path.join(os.tmpdir(), 'location-analyser-build-'));
beforeAll(() => {
    execFileSync(process.execPath, [
        path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'),
        '-p', path.join(ROOT, 'tsconfig.server.json'), '--outDir', BUILD,
    ]);
}, 60_000);
afterAll(() => fs.rmSync(BUILD, { recursive: true, force: true }));

// dist/app.js listens as soon as it is loaded and reads/writes timeline.json in
// the directory above it, so each server runs as a child process from a
// throwaway copy in a temp dir. Uploads never touch the repo's real timeline.json.
async function startServer({ timeline, timelinePath = '' }: { timeline?: string; timelinePath?: string } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'location-analyser-'));
    fs.mkdirSync(path.join(dir, 'dist'));
    for (const f of ['app.js', 'analyzer.js', 'holidays.js']) {
        fs.copyFileSync(path.join(BUILD, f), path.join(dir, 'dist', f));
    }
    fs.copyFileSync(path.join(ROOT, 'index.html'), path.join(dir, 'index.html'));
    // dist/frontend.js is deliberately not copied, to exercise the static read-error path.
    if (timeline) fs.copyFileSync(timeline, path.join(dir, 'timeline.json'));

    const port = await new Promise<number>(resolve => {
        const s = net.createServer().listen(0, '127.0.0.1', () => {
            const { port } = s.address() as net.AddressInfo;
            s.close(() => resolve(port));
        });
    });

    const child = spawn(process.execPath, [path.join('dist', 'app.js')], {
        cwd: dir,
        env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), TIMELINE_PATH: timelinePath }, // never touch a real exported timeline
    });
    await new Promise<void>((resolve, reject) => {
        child.stdout.on('data', (d: Buffer) => { if (d.toString().includes('Server running')) resolve(); });
        child.on('exit', code => reject(new Error(`server exited early with code ${code}`)));
    });

    return {
        dir,
        base: `http://127.0.0.1:${port}`,
        stop() {
            child.kill();
            fs.rmSync(dir, { recursive: true, force: true });
        },
    };
}

function analyzeUrl(base: string, params: Record<string, string>) {
    return `${base}/analyze?${new URLSearchParams(params)}`;
}

const WEEK = {
    placeId: 'test-place-id',
    startDate: '2024-01-15T00:00:00.000Z',
    endDate: '2024-01-19T23:59:59.000Z',
};

describe('static file allowlist', () => {
    let srv: Awaited<ReturnType<typeof startServer>>;
    beforeAll(async () => { srv = await startServer(); });
    afterAll(() => srv.stop());

    it('serves index.html at /', async () => {
        const res = await fetch(`${srv.base}/`);
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toBe('text/html');
        expect(await res.text()).toBe(fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8'));
    });

    it.each(['/app.js', '/analyzer.js', '/timeline.json', '/package.json', '/nope'])(
        'returns 404 for non-allowlisted path %s',
        async p => {
            const res = await fetch(`${srv.base}${p}`);
            expect(res.status).toBe(404);
            expect(await res.text()).toBe('404 Not Found');
        }
    );

    // fetch normalizes dot segments, so send these raw with http.get.
    it.each(['/../app.js', '/%2e%2e/app.js', '/..%2fapp.js'])(
        'returns 404 for traversal path %s',
        async p => {
            const status = await new Promise<number | undefined>((resolve, reject) => {
                http.get(`${srv.base}/`, { path: p }, res => { res.resume(); resolve(res.statusCode); })
                    .on('error', reject);
            });
            expect(status).toBe(404);
        }
    );

    it('returns 404 for GET /upload-timeline (POST only)', async () => {
        const res = await fetch(`${srv.base}/upload-timeline`);
        expect(res.status).toBe(404);
    });

    it('returns 500 when an allowlisted file cannot be read', async () => {
        const res = await fetch(`${srv.base}/frontend.js`);
        expect(res.status).toBe(500);
        expect(await res.text()).toBe('Server Error: ENOENT');
    });
});

describe('GET /analyze', () => {
    describe('with timeline data', () => {
        let srv: Awaited<ReturnType<typeof startServer>>;
        beforeAll(async () => { srv = await startServer({ timeline: FIXTURE }); });
        afterAll(() => srv.stop());

        it('returns 200 with the analysis result', async () => {
            const res = await fetch(analyzeUrl(srv.base, WEEK));
            expect(res.status).toBe(200);
            expect(res.headers.get('content-type')).toBe('application/json');
            const body = await res.json();
            expect(body.totalUniqueVisitDays).toBe(2);
            expect(body.totalEligibleWorkingDays).toBe(5);
            expect(body.visitedDates).toEqual(['2024-01-15', '2024-01-16']);
        });

        it('passes excludedDates and manualVisitedDates through', async () => {
            const res = await fetch(analyzeUrl(srv.base, {
                ...WEEK,
                excludedDates: JSON.stringify(['2024-01-19']),
                manualVisitedDates: JSON.stringify(['2024-01-18']),
            }));
            const body = await res.json();
            expect(body.totalEligibleWorkingDays).toBe(4);
            expect(body.visitedDates).toContain('2024-01-18');
        });

        it.each(['placeId', 'startDate', 'endDate'])('returns 400 when %s is missing', async key => {
            const params: Record<string, string> = { ...WEEK };
            delete params[key];
            const res = await fetch(analyzeUrl(srv.base, params));
            expect(res.status).toBe(400);
            expect((await res.json()).error).toMatch(/Missing parameters/);
        });

        it('returns 500 for an invalid date', async () => {
            const res = await fetch(analyzeUrl(srv.base, { ...WEEK, startDate: 'not-a-date' }));
            expect(res.status).toBe(500);
            expect((await res.json()).error).toMatch(/Invalid start or end date/);
        });

        it('returns 500 for malformed excludedDates JSON', async () => {
            const res = await fetch(analyzeUrl(srv.base, { ...WEEK, excludedDates: '[not json' }));
            expect(res.status).toBe(500);
        });
    });

    describe('without timeline data', () => {
        let srv: Awaited<ReturnType<typeof startServer>>;
        beforeAll(async () => { srv = await startServer(); });
        afterAll(() => srv.stop());

        it('returns 500 when timeline.json is missing', async () => {
            const res = await fetch(analyzeUrl(srv.base, WEEK));
            expect(res.status).toBe(500);
            expect((await res.json()).error).toMatch(/Failed to read timeline data/);
        });
    });
});

describe('GET /holidays', () => {
    let srv: Awaited<ReturnType<typeof startServer>>;
    beforeAll(async () => { srv = await startServer(); });
    afterAll(() => srv.stop());
    const write = (content: string) => fs.writeFileSync(path.join(srv.dir, 'holidays.json'), content);

    it('returns [] when holidays.json is missing', async () => {
        const res = await fetch(`${srv.base}/holidays`);
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual([]);
    });

    it('returns the cached dates, sorted and de-duplicated', async () => {
        write('["2026-09-01", {"date": "2026-08-14", "note": "Annual leave"}, "2026-09-01"]');
        expect(await (await fetch(`${srv.base}/holidays`)).json()).toEqual(['2026-08-14', '2026-09-01']);
    });

    it('returns 500 for malformed holidays.json', async () => {
        write('[oops');
        const res = await fetch(`${srv.base}/holidays`);
        expect(res.status).toBe(500);
        expect((await res.json()).error).toMatch(/Failed to read holidays.json/);
    });

    // fetch won't let us set Host, so use http.request.
    it('returns 403 with a foreign Host header (DNS rebinding)', async () => {
        write('["2026-08-14"]');
        const { status, body } = await new Promise<{ status?: number; body: string }>((resolve, reject) => {
            const req = http.request(`${srv.base}/holidays`, {
                agent: false,
                headers: { Host: `evil.example:${new URL(srv.base).port}` },
            }, res => {
                let body = '';
                res.on('data', chunk => { body += chunk; });
                res.on('end', () => resolve({ status: res.statusCode, body }));
            });
            req.on('error', reject);
            req.end();
        });
        expect(status).toBe(403);
        expect(body).not.toContain('2026-08-14');
    });
});

describe('POST /upload-timeline', () => {
    let srv: Awaited<ReturnType<typeof startServer>>;
    beforeAll(async () => { srv = await startServer(); });
    afterAll(() => srv.stop());

    const post = (body: string, contentType = 'application/json') =>
        fetch(`${srv.base}/upload-timeline`, {
            method: 'POST',
            headers: { 'Content-Type': contentType },
            body,
        });

    it('returns 415 for a non-JSON content type', async () => {
        const res = await post('{}', 'text/plain');
        expect(res.status).toBe(415);
        expect((await res.json()).error).toMatch(/application\/json/);
    });

    it('returns 400 for invalid JSON', async () => {
        const res = await post('{not json');
        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe('Invalid JSON');
    });

    it.each([['{}'], ['null'], ['{"semanticSegments":{}}']])(
        'returns 400 when semanticSegments is not an array (%s)',
        async body => {
            const res = await post(body);
            expect(res.status).toBe(400);
            expect((await res.json()).error).toMatch(/semanticSegments/);
        }
    );

    it('returns 200, writes timeline.json and makes it available to /analyze', async () => {
        const raw = fs.readFileSync(FIXTURE, 'utf8');
        const res = await post(raw);
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ ok: true, segments: JSON.parse(raw).semanticSegments.length });
        expect(fs.readFileSync(path.join(srv.dir, 'timeline.json'), 'utf8')).toBe(raw);

        const analysis = await fetch(analyzeUrl(srv.base, WEEK));
        expect(analysis.status).toBe(200);
    });

    it('returns 413 for a body over 200 MB', async () => {
        const chunk = Buffer.alloc(1024 * 1024, 0x20); // 1 MB of spaces
        const status = await new Promise<number | undefined>((resolve, reject) => {
            const req = http.request(`${srv.base}/upload-timeline`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
            });
            let done = false;
            req.on('response', res => { done = true; res.resume(); resolve(res.statusCode); req.destroy(); });
            req.on('error', err => { if (!done) reject(err); });
            let sent = 0;
            const pump = (): void => {
                while (!done && sent <= 201) {
                    sent++;
                    if (!req.write(chunk)) { req.once('drain', pump); return; }
                }
                if (!done) req.end();
            };
            pump();
        });
        expect(status).toBe(413);
    }, 30_000);
});

describe('GET/PATCH /state', () => {
    let srv: Awaited<ReturnType<typeof startServer>>;
    beforeAll(async () => { srv = await startServer(); });
    afterAll(() => srv.stop());

    const stateFile = () => path.join(srv.dir, 'state.json');
    const patch = (body: string, contentType = 'application/json') =>
        fetch(`${srv.base}/state`, { method: 'PATCH', headers: { 'Content-Type': contentType }, body });

    it('returns {} when state.json does not exist yet', async () => {
        expect(fs.existsSync(stateFile())).toBe(false);
        const res = await fetch(`${srv.base}/state`);
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({});
    });

    it('writes state.json and merges later PATCHes key by key', async () => {
        let res = await patch(JSON.stringify({ placeId: 'p1', excludedDates: '["2024-01-17"]' }));
        expect(res.status).toBe(200);
        res = await patch(JSON.stringify({ placeId: 'p2', startDate: '2024-01-01' }));
        const merged = { placeId: 'p2', excludedDates: '["2024-01-17"]', startDate: '2024-01-01' };
        expect(await res.json()).toEqual(merged);
        expect(JSON.parse(fs.readFileSync(stateFile(), 'utf8'))).toEqual(merged);
        expect(await (await fetch(`${srv.base}/state`)).json()).toEqual(merged);
    });

    it('writes atomically: no temp file is left and concurrent PATCHes all land', async () => {
        await Promise.all([
            patch(JSON.stringify({ startTime: '08:00' })),
            patch(JSON.stringify({ endTime: '18:00' })),
            patch(JSON.stringify({ manualVisitedDates: '["2024-01-18"]' })),
        ]);
        const state = JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
        expect(state).toMatchObject({ startTime: '08:00', endTime: '18:00', manualVisitedDates: '["2024-01-18"]' });
        expect(fs.readdirSync(srv.dir).filter(f => f.endsWith('.tmp'))).toEqual([]);
    });

    it('returns 415 for a non-JSON content type', async () => {
        expect((await patch('{}', 'text/plain')).status).toBe(415);
    });

    it.each([
        ['invalid JSON', '{not json', 'Invalid JSON'],
        ['an array', '[]', 'Body must be a JSON object'],
        ['null', 'null', 'Body must be a JSON object'],
        ['an unknown key', '{"evil":"x"}', 'Unknown key: evil'],
        ['a non-string value', '{"placeId":1}', 'placeId must be a string'],
        ['a date list that is not JSON', '{"excludedDates":"nope"}', 'excludedDates must be a JSON array of YYYY-MM-DD dates'],
        ['a date list with a bad date', '{"manualVisitedDates":"[\\"17/01/2024\\"]"}', 'manualVisitedDates must be a JSON array of YYYY-MM-DD dates'],
    ])('returns 400 for %s and leaves state.json unchanged', async (_, body, error) => {
        const before = fs.readFileSync(stateFile(), 'utf8');
        const res = await patch(body);
        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe(error);
        expect(fs.readFileSync(stateFile(), 'utf8')).toBe(before);
    });

    it('returns 413 for a body over 64 KB', async () => {
        const res = await patch(JSON.stringify({ placeId: 'x'.repeat(65 * 1024) }));
        expect(res.status).toBe(413);
    });

    // fetch won't let us set Host, so use http.request.
    it.each(['GET', 'PATCH'])('returns 403 for %s with a foreign Host header (DNS rebinding)', async method => {
        const status = await new Promise<number | undefined>((resolve, reject) => {
            const req = http.request(`${srv.base}/state`, {
                method,
                agent: false,
                headers: { Host: `evil.example:${new URL(srv.base).port}`, 'Content-Type': 'application/json' },
            }, res => { res.resume(); resolve(res.statusCode); });
            req.on('error', reject);
            req.end(method === 'PATCH' ? '{"placeId":"pwned"}' : undefined);
        });
        expect(status).toBe(403);
        expect(JSON.parse(fs.readFileSync(stateFile(), 'utf8')).placeId).toBe('p2');
    });

    it('sends no CORS headers', async () => {
        const res = await fetch(`${srv.base}/state`, { headers: { Origin: 'https://evil.example' } });
        expect(res.headers.get('access-control-allow-origin')).toBeNull();
    });
});

describe('PATCH /state?ifEmpty=1 (first-browser migration)', () => {
    let srv: Awaited<ReturnType<typeof startServer>>;
    beforeAll(async () => { srv = await startServer(); });
    afterAll(() => srv.stop());

    const migrate = (placeId: string) => fetch(`${srv.base}/state?ifEmpty=1`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ placeId }),
    }).then(r => r.json());

    it('lets only one of two concurrent migrations write, and returns the winner to both', async () => {
        const [a, b] = await Promise.all([migrate('browser-a'), migrate('browser-b')]);
        expect(a).toEqual(b);
        expect(JSON.parse(fs.readFileSync(path.join(srv.dir, 'state.json'), 'utf8'))).toEqual(a);
    });

    it('leaves existing state untouched', async () => {
        const before = fs.readFileSync(path.join(srv.dir, 'state.json'), 'utf8');
        await migrate('late-browser');
        expect(fs.readFileSync(path.join(srv.dir, 'state.json'), 'utf8')).toBe(before);
    });
});

describe('TIMELINE_PATH with same-named Drive copies', () => {
    it('analyses and uploads to the most recently created copy', async () => {
        const drive = fs.mkdtempSync(path.join(os.tmpdir(), 'location-analyser-drive-'));
        const empty = JSON.stringify({ semanticSegments: [] });
        fs.writeFileSync(path.join(drive, 'Timeline (1).json'), empty);
        fs.writeFileSync(path.join(drive, 'Timeline-other.json'), empty);
        await new Promise(r => setTimeout(r, 50));
        fs.writeFileSync(path.join(drive, 'Timeline (2).json'), fs.readFileSync(FIXTURE)); // copyFileSync would keep the fixture's birth time
        await new Promise(r => setTimeout(r, 50));
        fs.writeFileSync(path.join(drive, 'Timeline (2) old.json'), empty); // not a copy: ignored
        fs.mkdirSync(path.join(drive, 'Timeline (3).json')); // not a file: ignored
        fs.symlinkSync(path.join(drive, 'gone.json'), path.join(drive, 'Timeline (4).json')); // dangling: ignored
        const srv = await startServer({ timelinePath: path.join(drive, 'Timeline.json') });
        try {
            const body = await (await fetch(analyzeUrl(srv.base, WEEK))).json();
            expect(body.totalUniqueVisitDays).toBe(2);

            await fetch(`${srv.base}/upload-timeline`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: empty,
            });
            expect(fs.readFileSync(path.join(drive, 'Timeline (2).json'), 'utf8')).toBe(empty);
            expect(fs.existsSync(path.join(drive, 'Timeline.json'))).toBe(false);
        } finally {
            srv.stop();
            fs.rmSync(drive, { recursive: true, force: true });
        }
    });
});
