// headers.js (mail-ses): the SES headers of one gateway send. With MAM_MAIL_SES_CONFIGURATION_SET set (the members configuration set,
// deploy/aws/members_mail.tf) every send carries X-SES-CONFIGURATION-SET and X-SES-MESSAGE-TAGS: mam_uid=<uid> (SES strips both before
// delivery): the bounce / complaint events then name the member (feedback.js).
// Pure: null -> no headers, when no configuration set is configured. uid is digits only, a legal tag value.
export function sesHeaders(e, ctx = {}) {
  const set = String(e.MAM_MAIL_SES_CONFIGURATION_SET || '').trim();
  if (!set || /[\r\n]/.test(set)) return null;
  const h = { 'X-SES-CONFIGURATION-SET': set };
  if (/^\d{1,12}$/.test(String(ctx.uid ?? ''))) h['X-SES-MESSAGE-TAGS'] = `mam_uid=${ctx.uid}`;
  return h;
}
