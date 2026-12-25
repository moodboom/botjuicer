// mail-ses: Amazon SES for the members' mail gateway: the configuration-set headers on every send (headers.js), the SNS feedback
// route (bounces and complaints: routes.js, feedback.js) and the "mail blocked" mark it sets. Inert until
// MAM_MAIL_SES_CONFIGURATION_SET / MAM_MAIL_FEEDBACK_TOPIC are set.
import { mailBlockedOf, setMailBlocked } from './feedback.js';
import { sesHeaders } from './headers.js';
import { sesRoutes } from './routes.js';

export function setup(ctx) {
  const on = ctx.hooks.on;
  on('mailHeaders', (env, c) => sesHeaders(env, c));
  on('mailBlocked', (uid) => mailBlockedOf(uid)); // the marker {at, feedback, detail}, or nothing
  on('adminMember', (uid) => ({ mailBlocked: mailBlockedOf(uid) }));
  on('adminMemberSet', (uid, body) => { if (body.mail_blocked !== undefined) setMailBlocked(uid, body.mail_blocked); });
}

// POST ses/feedback: open to a caller without a session (the SNS signature is the authentication)
export default async function register(app, ctx) {
  ctx.routes.ungated('ses/feedback');
  await app.register(sesRoutes);
}
