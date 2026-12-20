import http from 'k6/http';
import crypto from 'k6/crypto';
import { check, sleep } from 'k6';

const BASE_URL = __ENV.BASE_URL || 'http://localhost:3000';
const APP_SECRET = __ENV.APP_SECRET || 'testsecret';

export const options = {
  stages: [
    { duration: '20s', target: 2 },
    { duration: '40s', target: 5 },
    { duration: '20s', target: 0 },
  ],
  thresholds: {
    http_req_failed: ['rate<0.01'],
    http_req_duration: ['p(95)<1000'],
  },
};

function sign(body) {
  const sig = crypto.hmac('sha256', APP_SECRET, body, 'hex');
  return `sha256=${sig}`;
}

export default function () {
  const from = `91${String(1000000000 + (__VU * 100000) + __ITER).slice(0, 10)}`;
  const body = JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [{
      changes: [{
        value: {
          messages: [{
            from,
            id: `wamid.load.${__VU}.${__ITER}.${Date.now()}`,
            timestamp: String(Math.floor(Date.now() / 1000)),
            type: 'text',
            text: { body: 'Hello, what services do you offer?' },
          }],
        },
      }],
    }],
  });

  const res = http.post(`${BASE_URL}/webhook`, body, {
    headers: {
      'Content-Type': 'application/json',
      'X-Hub-Signature-256': sign(body),
    },
  });

  check(res, {
    'queued (200)': (r) => r.status === 200,
    'not server error': (r) => r.status < 500 || r.status === 503,
  });

  sleep(0.2);
}
