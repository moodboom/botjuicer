// routes.js (mail-ses): POST ses/feedback, the Amazon SNS endpoint of the members' mail feedback loop (docs/design/tooling.md T5). The ONE
// unauthenticated write besides login: no session, no CSRF (an open path of the api gate, index.js) because SNS cannot have either; feedback.js
// authenticates by SNS signature + the configured topic ARN before anything is written. SNS sends the JSON as text/plain.
import { handleFeedback } from './feedback.js';

export async function sesRoutes(app, opts = {}) {
  app.addContentTypeParser('text/plain', { parseAs: 'string' }, (req, body, done) => {
    try { done(null, JSON.parse(body)); } catch { const e = new Error('Invalid JSON body.'); e.statusCode = 400; done(e); }
  });
  app.post('/ses/feedback', { bodyLimit: 256 * 1024 }, async (req, reply) => {
    const r = await handleFeedback(req.body, opts.feedback || {});
    return reply.code(r.status).send(r.body);
  });
}
