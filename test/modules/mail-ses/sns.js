// sns.js: a test SNS signer. Generates an RSA key + self-signed certificate at test time (openssl CLI, no checked-in key) and signs
// messages the way SNS does (canonical string per the SNS docs, SignatureVersion 1 = SHA1 / 2 = SHA256).
import { execFileSync } from 'node:child_process';
import { createSign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const CERT_URL = 'https://sns.us-west-2.amazonaws.com/SimpleNotificationService-test.pem';
export const TOPIC = 'arn:aws:sns:us-west-2:123456789012:mam-members-mail-feedback';

export function makeSigner() {
  const d = mkdtempSync(join(tmpdir(), 'mam-sns-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(d, 'k.pem'), '-out', join(d, 'c.pem'), '-subj', '/CN=sns.test', '-days', '2'], { stdio: 'ignore' });
  const key = readFileSync(join(d, 'k.pem'), 'utf8'), cert = readFileSync(join(d, 'c.pem'), 'utf8');
  rmSync(d, { recursive: true, force: true });
  // The canonical string is built here independently of feedback.js (a shared bug would hide itself).
  const order = { Notification: ['Message', 'MessageId', 'Subject', 'Timestamp', 'TopicArn', 'Type'], SubscriptionConfirmation: ['Message', 'MessageId', 'SubscribeURL', 'Timestamp', 'Token', 'TopicArn', 'Type'] };
  const sign = (msg, version = 1) => {
    const s = createSign(version === 2 ? 'RSA-SHA256' : 'RSA-SHA1');
    s.update(order[msg.Type].filter((k) => k in msg).map((k) => `${k}\n${msg[k]}\n`).join(''));
    return { ...msg, SignatureVersion: String(version), Signature: s.sign(key, 'base64'), SigningCertURL: CERT_URL };
  };
  return { cert, sign };
}

// A Notification carrying an SES event, signed.
export function notification(signer, event, o = {}) {
  return signer.sign({ Type: 'Notification', MessageId: 'm-1', TopicArn: o.topic ?? TOPIC, Subject: 'Amazon SES Email Event Notification', Message: JSON.stringify(event), Timestamp: '2026-11-06T12:00:00.000Z' }, o.version ?? 1);
}
export const bounce = (uid, type = 'Permanent') => ({ eventType: 'Bounce', bounce: { bounceType: type, bounceSubType: 'General', bouncedRecipients: [{ emailAddress: 'gone@example.org' }] }, mail: { messageId: 'abc', tags: { mam_uid: [String(uid)] }, destination: ['gone@example.org'] } });
export const complaint = (uid) => ({ eventType: 'Complaint', complaint: { complainedRecipients: [{ emailAddress: 'x@example.org' }], complaintFeedbackType: 'abuse' }, mail: { messageId: 'def', tags: { mam_uid: [String(uid)] } } });
