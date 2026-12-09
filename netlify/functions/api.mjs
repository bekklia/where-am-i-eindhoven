// Runs the existing Express app (server.js) as a Netlify Function for every /api/* request.
// Data is stored in Netlify Blobs instead of data/db.json (see createBlobDb in db.js).
// Uses Netlify's modern (ESM) function format; the Request is translated into the
// Lambda-style event that serverless-http feeds to Express.
import serverless from 'serverless-http';

process.env.DB_BACKEND = 'blobs';
const { app, db } = await import('../../server.js');
const handle = serverless(app);

export default async (req, context) => {
  const url = new URL(req.url);
  const body = req.method === 'GET' || req.method === 'HEAD' ? null : await req.text();
  const event = {
    httpMethod: req.method,
    path: url.pathname,
    headers: Object.fromEntries(req.headers),
    queryStringParameters: Object.fromEntries(url.searchParams),
    body: body || null,
    isBase64Encoded: false,
    requestContext: { identity: { sourceIp: context?.ip } },
  };

  const res = await handle(event, {});
  await db.flushNow(); // persist any changes before the function is frozen

  const headers = new Headers();
  for (const [k, v] of Object.entries(res.headers || {})) headers.set(k, String(v));
  for (const [k, vs] of Object.entries(res.multiValueHeaders || {})) {
    for (const v of vs) headers.append(k, String(v));
  }
  const payload = res.isBase64Encoded ? Buffer.from(res.body || '', 'base64') : res.body;
  const noBody = [204, 304].includes(res.statusCode) || req.method === 'HEAD';
  return new Response(noBody ? null : payload, { status: res.statusCode, headers });
};

export const config = { path: '/api/*' };
