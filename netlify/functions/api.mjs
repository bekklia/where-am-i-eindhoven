// Runs the existing Express app (server.js) as a Netlify Function for every /api/* request.
// Data is stored in Netlify Blobs instead of data/db.json (see createBlobDb in db.js).
import serverless from 'serverless-http';
import { connectLambda } from '@netlify/blobs';

process.env.DB_BACKEND = 'blobs';
const { app, db } = await import('../../server.js');
const handle = serverless(app);

const FN_PREFIX = '/.netlify/functions/api';

export const handler = async (event, context) => {
  connectLambda(event); // gives @netlify/blobs its credentials for this invocation
  if (event.path?.startsWith(FN_PREFIX)) event.path = `/api${event.path.slice(FN_PREFIX.length)}`;
  const response = await handle(event, context);
  await db.flushNow(); // persist any changes before the function is frozen
  return response;
};
