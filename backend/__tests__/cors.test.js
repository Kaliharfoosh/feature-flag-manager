// ST-21: CORS lets only our own website call the API from a browser (S2, set up in PR #10).
// A browser only lets a page read an answer from another address when the API sends back
// Access-Control-Allow-Origin with that page's exact address. So the test is simple: our site
// gets the header, every other site gets none, and look-alike addresses do not slip through.
// No database: the pool is mocked.
const request = require('supertest');

jest.mock('connect-pg-simple', () => (session) => session.MemoryStore);
jest.mock('../db/pool', () => ({ pool: { connect: jest.fn(), query: jest.fn() } }));

process.env.SESSION_SECRET = 'session-secret-for-cors-tests';
process.env.LOG_LEVEL = 'silent';

const { buildApp } = require('../build-app');
const { pool } = require('../db/pool');

const OUR_SITE = 'http://ffm-web.s3-website.localhost.floci.io:4566';
const OTHER_SITES = [
  'https://evil.example',
  `${OUR_SITE}.evil.example`,                       // starts with our address
  'http://evil-ffm-web.s3-website.localhost.floci.io:4566',
  'https://ffm-web.s3-website.localhost.floci.io:4566', // https instead of http
  'null',                                           // sandboxed iframe or a file:// page
];

const savedOrigins = process.env.CORS_ORIGINS;
afterAll(() => {
  if (savedOrigins === undefined) delete process.env.CORS_ORIGINS;
  else process.env.CORS_ORIGINS = savedOrigins;
});
beforeEach(() => pool.query.mockResolvedValue({ rows: [{ '?column?': 1 }] }));

// The login preflight: what a browser sends before POST /auth/login from another address.
function preflight(app, origin) {
  return request(app).options('/api/v1/auth/login')
    .set('Origin', origin)
    .set('Access-Control-Request-Method', 'POST')
    .set('Access-Control-Request-Headers', 'content-type,x-turnstile-token');
}

describe('Floci: CORS_ORIGINS is our S3 website', () => {
  let app;
  beforeAll(() => {
    process.env.CORS_ORIGINS = OUR_SITE;
    app = buildApp();
  });

  test('our website may read answers, with the login cookie', async () => {
    const res = await request(app).get('/api/v1/health').set('Origin', OUR_SITE);
    expect(res.headers['access-control-allow-origin']).toBe(OUR_SITE);
    expect(res.headers['access-control-allow-credentials']).toBe('true');
  });

  test('our website passes the login preflight', async () => {
    const res = await preflight(app, OUR_SITE);
    expect(res.status).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe(OUR_SITE);
  });

  test.each(OTHER_SITES)('%s gets no Access-Control-Allow-Origin', async (origin) => {
    const res = await request(app).get('/api/v1/health').set('Origin', origin);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  test.each(OTHER_SITES)('%s fails the login preflight (no Access-Control-Allow-Origin)', async (origin) => {
    const res = await preflight(app, origin);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  test('the header is never a wildcard', async () => {
    const res = await request(app).get('/api/v1/health').set('Origin', OUR_SITE);
    expect(res.headers['access-control-allow-origin']).not.toBe('*');
  });
});

describe('Vercel: CORS_ORIGINS is not set (site and API share one address)', () => {
  let app;
  beforeAll(() => {
    delete process.env.CORS_ORIGINS;
    app = buildApp();
  });

  test.each([OUR_SITE, ...OTHER_SITES])('%s gets no Access-Control-Allow-Origin', async (origin) => {
    const res = await request(app).get('/api/v1/health').set('Origin', origin);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });
});
