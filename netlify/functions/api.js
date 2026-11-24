import serverless from 'serverless-http';
import { app } from '../../server/src/app.js';

const serverlessHandler = serverless(app, {
  binary: ['application/pdf']
});

export const handler = async (event, context) => {
  // Normalize path if Netlify function rewrite prefix is present
  if (event.path && event.path.startsWith('/.netlify/functions/api')) {
    event.path = event.path.replace('/.netlify/functions/api', '/api');
  }
  return serverlessHandler(event, context);
};
