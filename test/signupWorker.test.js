import assert from 'node:assert/strict';
import { test } from 'node:test';
import worker from '../worker/signup/src/index.mjs';

const env = {
  WORKER_BASE_URL: 'https://nlrb-signup.logjam.workers.dev',
  ALLOWED_ORIGIN: 'https://chom.ps',
  OWNER_EMAIL: 'filings@chom.ps',
  DASHBOARD_URL: 'https://chom.ps/filings/nlrb/',
  RESEND_SEGMENT_ID: 'fake-segment-id',
  RESEND_API_KEY: 'fake-resend-key',
  APPROVAL_SECRET: 'test-secret-do-not-use-in-prod',
};

function withMockedFetch(handler, fn) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    return handler(String(url), options);
  };
  return fn(calls).finally(() => {
    globalThis.fetch = original;
  });
}

function extractLink(html, path) {
  const m = html.match(new RegExp(`href="([^"]*${path}\\?token=[^"]+)"`));
  return m ? m[1].replace(/&amp;/g, '&') : null;
}

// Extracts the token embedded in the action-confirmation page's hidden
// form field (what a GET on /approve or /confirm renders).
function extractFormToken(html) {
  const m = html.match(/name="token" value="([^"]+)"/);
  return m ? m[1].replace(/&amp;/g, '&') : null;
}

// Simulates clicking the button on an action-confirmation page: a real
// browser form POST, not a fetch/XHR call.
function postToken(path, token, env) {
  return worker.fetch(
    new Request(`https://nlrb-signup.logjam.workers.dev${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `token=${encodeURIComponent(token)}`,
    }),
    env
  );
}

test('submitting a request emails the owner with working approve/decline links, and nothing is subscribed yet', async () => {
  await withMockedFetch(
    (url) => {
      assert.match(url, /api\.resend\.com\/emails$/);
      return new Response('{"id":"email-1"}', { status: 200 });
    },
    async (calls) => {
      const res = await worker.fetch(
        new Request('https://nlrb-signup.logjam.workers.dev/request', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Ada Lovelace', email: 'ada@example.test' }),
        }),
        env
      );
      assert.equal(res.status, 200);
      assert.equal(calls.length, 1);
      const body = JSON.parse(calls[0].options.body);
      assert.equal(body.to, 'filings@chom.ps');
      assert.match(body.html, /Ada Lovelace/);
      assert.match(body.html, /ada@example\.test/);
      assert.ok(extractLink(body.html, '/approve'));
      assert.ok(extractLink(body.html, '/decline'));
    }
  );
});

test('rejects a missing name or invalid email without sending anything', async () => {
  await withMockedFetch(
    () => {
      throw new Error('should not call Resend');
    },
    async () => {
      const resBadEmail = await worker.fetch(
        new Request('https://nlrb-signup.logjam.workers.dev/request', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Ada', email: 'not-an-email' }),
        }),
        env
      );
      assert.equal(resBadEmail.status, 400);

      const resNoName = await worker.fetch(
        new Request('https://nlrb-signup.logjam.workers.dev/request', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: '  ', email: 'ada@example.test' }),
        }),
        env
      );
      assert.equal(resNoName.status, 400);
    }
  );
});

test('full flow: request -> owner approves -> requester confirms -> added to segment, not resurrected on decline', async () => {
  let ownerEmailHtml;
  let confirmEmailTo;
  let confirmEmailHtml;
  const contactCalls = [];

  const fetchHandler = (url, options) => {
    if (url.endsWith('/emails')) {
      const body = JSON.parse(options.body);
      if (body.to === env.OWNER_EMAIL) ownerEmailHtml = body.html;
      else {
        confirmEmailTo = body.to;
        confirmEmailHtml = body.html;
      }
      return new Response('{"id":"email-x"}', { status: 200 });
    }
    if (url.endsWith('/contacts')) {
      contactCalls.push({ type: 'create', body: JSON.parse(options.body) });
      return new Response('{"id":"contact-1"}', { status: 200 });
    }
    throw new Error('Unexpected fetch: ' + url);
  };

  await withMockedFetch(fetchHandler, async () => {
    // 1. Submit request.
    await worker.fetch(
      new Request('https://nlrb-signup.logjam.workers.dev/request', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Grace Hopper', email: 'grace@example.test' }),
      }),
      env
    );
    const approveUrl = extractLink(ownerEmailHtml, '/approve');
    const declineUrl = extractLink(ownerEmailHtml, '/decline');
    assert.ok(approveUrl && declineUrl);

    // 2a. GET on the approve link only renders a confirmation page - an
    // email scanner prefetching this link must never trigger a send.
    const approvePageRes = await worker.fetch(new Request(approveUrl), env);
    assert.equal(approvePageRes.status, 200);
    assert.equal(confirmEmailTo, undefined);
    const approveToken = extractFormToken(await approvePageRes.text());
    assert.ok(approveToken);

    // 2b. Only the actual button-click (POST) sends the confirm email.
    const approveRes = await postToken('/approve', approveToken, env);
    assert.equal(approveRes.status, 200);
    assert.equal(confirmEmailTo, 'grace@example.test');
    assert.match(confirmEmailHtml, /chom\.ps\/filings\/nlrb/);
    assert.match(confirmEmailHtml, /filings@chom\.ps/);
    assert.equal(contactCalls.length, 0);

    // 3a. Same for confirm: GET only renders the page, no segment add yet.
    const confirmUrl = extractLink(confirmEmailHtml, '/confirm');
    assert.ok(confirmUrl);
    const confirmPageRes = await worker.fetch(new Request(confirmUrl), env);
    assert.equal(confirmPageRes.status, 200);
    assert.equal(contactCalls.length, 0);
    const confirmToken = extractFormToken(await confirmPageRes.text());
    assert.ok(confirmToken);

    // 3b. The actual confirm click adds them to the segment.
    const confirmRes = await postToken('/confirm', confirmToken, env);
    assert.equal(confirmRes.status, 200);
    assert.equal(contactCalls.length, 1);
    assert.equal(contactCalls[0].body.email, 'grace@example.test');
    assert.deepEqual(contactCalls[0].body.segments, [{ id: 'fake-segment-id' }]);

    // 4. The decline link from the SAME original request, used afterwards,
    // must still just decline cleanly (independent branches) without ever
    // touching contacts again.
    const declineRes = await worker.fetch(new Request(declineUrl), env);
    assert.equal(declineRes.status, 200);
    assert.equal(contactCalls.length, 1);
  });
});

test('repeated GETs on the approve/confirm links (simulating an email scanner) never trigger the side effect', async () => {
  let ownerEmailHtml;
  const sendCalls = [];
  const contactCalls = [];

  await withMockedFetch(
    (url, options) => {
      if (url.endsWith('/emails')) {
        const body = JSON.parse(options.body);
        sendCalls.push(body);
        if (body.to === env.OWNER_EMAIL) ownerEmailHtml = body.html;
        return new Response('{"id":"email-x"}', { status: 200 });
      }
      if (url.endsWith('/contacts')) {
        contactCalls.push(JSON.parse(options.body));
        return new Response('{"id":"contact-1"}', { status: 200 });
      }
      throw new Error('Unexpected fetch: ' + url);
    },
    async () => {
      await worker.fetch(
        new Request('https://nlrb-signup.logjam.workers.dev/request', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Scanner Target', email: 'target@example.test' }),
        }),
        env
      );
      const approveUrl = extractLink(ownerEmailHtml, '/approve');

      // A scanner (or a human re-opening the email) GETs the same link
      // repeatedly - none of these may send the confirm email.
      for (let i = 0; i < 5; i++) {
        await worker.fetch(new Request(approveUrl), env);
      }
      assert.equal(sendCalls.length, 1); // only the original owner-notification email

      // One real click (POST) sends exactly one confirm email, even if
      // the resulting confirm link is then also scanned repeatedly.
      const approvePageRes = await worker.fetch(new Request(approveUrl), env);
      const approveToken = extractFormToken(await approvePageRes.text());
      await postToken('/approve', approveToken, env);
      assert.equal(sendCalls.length, 2);

      const confirmUrl = extractLink(sendCalls[1].html, '/confirm');
      for (let i = 0; i < 5; i++) {
        await worker.fetch(new Request(confirmUrl), env);
      }
      assert.equal(contactCalls.length, 0);
      assert.equal(sendCalls.length, 2); // scanning /confirm never sends anything either
    }
  );
});

test('confirm falls back to add-existing-contact-to-segment when contact creation fails', async () => {
  let confirmUrl;
  const contactCalls = [];

  await withMockedFetch(
    (url, options) => {
      if (url.endsWith('/emails')) {
        return new Response('{"id":"e"}', { status: 200 });
      }
      if (url.endsWith('/contacts')) {
        contactCalls.push('create');
        return new Response('{"message":"contact already exists"}', { status: 409 });
      }
      if (url.includes('/contacts/') && url.includes('/segments/')) {
        contactCalls.push('add-to-segment');
        assert.ok(decodeURIComponent(url).includes('existing@example.test'));
        return new Response('{"object":"contact"}', { status: 200 });
      }
      throw new Error('Unexpected fetch: ' + url);
    },
    async (calls) => {
      await worker.fetch(
        new Request('https://nlrb-signup.logjam.workers.dev/request', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Existing Person', email: 'existing@example.test' }),
        }),
        env
      );
      const ownerHtml = JSON.parse(calls[0].options.body).html;
      const approveUrl = extractLink(ownerHtml, '/approve');

      const approvePageRes = await worker.fetch(new Request(approveUrl), env);
      await postToken('/approve', extractFormToken(await approvePageRes.text()), env);
      const confirmHtml = JSON.parse(calls[1].options.body).html;
      confirmUrl = extractLink(confirmHtml, '/confirm');

      const confirmPageRes = await worker.fetch(new Request(confirmUrl), env);
      const confirmRes = await postToken('/confirm', extractFormToken(await confirmPageRes.text()), env);
      assert.equal(confirmRes.status, 200);
      assert.deepEqual(contactCalls, ['create', 'add-to-segment']);
    }
  );
});

test('a tampered token is rejected', async () => {
  await withMockedFetch(
    () => {
      throw new Error('should not reach Resend with a bad token');
    },
    async () => {
      // A confirm link with an arbitrary, unsigned token must not work.
      const res = await worker.fetch(
        new Request('https://nlrb-signup.logjam.workers.dev/confirm?token=bogus.notarealsignature'),
        env
      );
      assert.equal(res.status, 400);
    }
  );
});

test('a token with a tampered payload (e.g. swapped email) fails verification even though it is well-formed', async () => {
  await withMockedFetch(
    () => new Response('{"id":"e"}', { status: 200 }),
    async (calls) => {
      await worker.fetch(
        new Request('https://nlrb-signup.logjam.workers.dev/request', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Real Person', email: 'real@example.test' }),
        }),
        env
      );
      const ownerHtml = JSON.parse(calls[0].options.body).html;
      const approveUrl = extractLink(ownerHtml, '/approve');
      const token = new URL(approveUrl).searchParams.get('token');
      const [payloadB64] = token.split('.');
      const tamperedPayload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
      tamperedPayload.email = 'attacker@example.test';
      const tamperedB64 = Buffer.from(JSON.stringify(tamperedPayload)).toString('base64url');
      const sig = token.split('.')[1];
      const tamperedToken = `${tamperedB64}.${sig}`;

      const callsBefore = calls.length;
      // Check both the GET (page render) and POST (actual action) paths -
      // tampering must be caught at both.
      const getRes = await worker.fetch(
        new Request(`https://nlrb-signup.logjam.workers.dev/approve?token=${encodeURIComponent(tamperedToken)}`),
        env
      );
      assert.equal(getRes.status, 400);
      const postRes = await postToken('/approve', tamperedToken, env);
      assert.equal(postRes.status, 400);
      // Rejected before ever sending the requester a (now-wrong) confirm email.
      assert.equal(calls.length, callsBefore);
    }
  );
});

test('CORS preflight reflects the configured allowed origin', async () => {
  const res = await worker.fetch(
    new Request('https://nlrb-signup.logjam.workers.dev/request', { method: 'OPTIONS' }),
    env
  );
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), 'https://chom.ps');
});
