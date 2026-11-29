const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const source = fs.readFileSync(path.join(__dirname, '..', 'qbittorrent-interceptor.user.js'), 'utf8');
const title = { id: 42, kind: 'tv', name: 'Example Show', year: '2024', overview: 'A show.' };
const initialState = { destinations: ['/media/TV'], sources: [{ enabled: true }], subscriptions: [] };
const plain = value => JSON.parse(JSON.stringify(value));
const tick = () => new Promise(resolve => setImmediate(resolve));

function setup(t, { state = initialState, handler, storage = {}, addOK = true } = {}) {
    const dom = new JSDOM('<!doctype html><title>Example Show S01E05</title><body></body>', {
        url: 'https://tracker.example/show', runScripts: 'outside-only',
    });
    t.after(() => dom.window.close());
    const w = dom.window;
    const saved = new Map(Object.entries({ qbit_daemon_enabled: true, qbit_daemon_url: 'http://daemon:8791', qbit_daemon_token: 'secret', ...storage }));
    const requests = [];
    const adds = [];
    const menus = new Map();
    w.GM_getValue = (key, fallback) => saved.has(key) ? saved.get(key) : fallback;
    w.GM_setValue = (key, value) => saved.set(key, value);
    w.GM_addStyle = () => {};
    w.GM_registerMenuCommand = (name, callback) => menus.set(name, callback);
    w.GM_xmlhttpRequest = options => {
        requests.push(options);
        queueMicrotask(() => {
            const command = typeof options.data === 'string' && options.data ? JSON.parse(options.data) : null;
            const result = handler?.(command, options);
            if (result === 'pending') return;
            if (result?.event) return options[result.event]();
            const body = result?.body ?? (options.url.endsWith('/auth/login') ? { token: 'login-token' } : command?.action === 'discover' ? { titles: [title] } : command ? { message: 'Subscription saved' } : { state });
            options.onload({ status: result?.status || 200, responseText: typeof body === 'string' ? body : JSON.stringify(body) });
        });
        return { abort() {} };
    };
    w.__add = async (...args) => { adds.push(args); return addOK; };
    w.eval(source.replace('    init();\n})();', `
        globalThis.__test = { parseShowHint, validateDaemonSettings, daemonRequest, loginToDaemon, showFollowModal, showConfigModal,
            handleLink, setupMagnetProtocolInterceptor, handleTorrentDownload, interpretAddResponse, qbitRequestBinary,
            stubAdds() { signInFromGestureIfNeeded = async () => true; addTorrentByUrl = globalThis.__add; addTorrentByFile = globalThis.__add; },
            stubBlob(blob) { downloadTorrentFile = async () => blob; }
        };
    })();`));
    const api = w.__test;
    api.stubAdds();
    const find = selector => w.document.querySelector(selector);
    const choose = () => {
        find('.qbit-show-title').value = '42';
        find('.qbit-show-title').dispatchEvent(new w.Event('change'));
    };
    const commands = () => requests.filter(r => r.data).map(r => JSON.parse(r.data));
    return { w, api, saved, requests, adds, menus, find, choose, commands };
}

test('release hints understand episodes, season packs, underscores, and malformed names', t => {
    const { api } = setup(t);
    for (const [name, query, season, episode] of [
        ['Example.Show.S01E05.1080p', 'Example Show', 1, 5],
        ['Example_Show_2x12_2160p', 'Example Show', 2, 12],
        ['Example Show Season 3', 'Example Show', 3, 1],
        ['Example Show S02', 'Example Show', 2, 1],
        ['No episode.torrent', 'No episode', 0, 1],
        [null, '', 0, 1],
    ]) assert.deepEqual(plain(api.parseShowHint(name)), { query, season, episode });
});

test('daemon uses bearer auth through GM, preserves base paths, rejects unsafe settings', async t => {
    const { api, requests } = setup(t);
    await api.daemonRequest({ action: 'state' }, { url: 'https://host/qbt-dl///', token: 'secret' });
    assert.equal(requests[0].url, 'https://host/qbt-dl/api/v1/library');
    assert.equal(requests[0].headers.Authorization, 'Bearer secret');
    assert.equal(requests[0].anonymous, true);
    assert.equal(requests[0].redirect, 'error');
    assert.equal(requests[0].headers.Cookie, undefined);
    for (const url of ['javascript:alert(1)', 'file:///tmp', 'https://user:pass@host', 'https://host/?q=x', 'https://host/#x', 'broken']) {
        await assert.rejects(api.daemonRequest(null, { url, token: 'secret' }), /HTTP\(S\)/);
    }
    await assert.rejects(api.daemonRequest(null, { url: 'https://host', token: '' }), /Click Connect/);
});

for (const [label, response, pattern] of [
    ['unauthorized', { status: 401 }, /rejected the token/],
    ['old daemon', { status: 404 }, /3.4.0/],
    ['proxy HTML', { body: '<html>login</html>' }, /invalid response/],
    ['API validation', { status: 400, body: { error: 'choose a configured destination' } }, /configured destination/],
    ['network', { event: 'onerror' }, /Cannot reach/],
    ['timeout', { event: 'ontimeout' }, /timed out/],
]) test(`daemon reports ${label} errors`, async t => {
    const { api } = setup(t, { handler: () => response });
    await assert.rejects(api.daemonRequest(null, { url: 'https://host', token: 'secret' }), pattern);
});

for (const mode of ['future', 'missing', 'from']) test(`follow-only saves ${mode} scope after explicit catalog selection`, async t => {
    const ctx = setup(t);
    ctx.api.showFollowModal('Example.Show.S01E05.1080p');
    await tick();
    assert.equal(ctx.find('.qbit-confirm').disabled, true);
    assert.equal(ctx.find('.qbit-show-query').value, 'Example Show');
    ctx.choose();
    ctx.find('.qbit-show-mode').value = mode;
    ctx.find('.qbit-show-mode').dispatchEvent(new ctx.w.Event('change'));
    assert.equal(ctx.find('.qbit-show-from').hidden, mode !== 'from');
    ctx.find('.qbit-confirm').click();
    await tick();
    const subscription = ctx.commands().find(c => c.action === 'subscribe').subscription;
    assert.deepEqual(subscription, { title, mode, enabled: true, destination: '/media/TV', fromSeason: 1, fromEpisode: 5 });
    assert.equal(ctx.adds.length, 0);
    assert.equal(ctx.find('.qbit-modal'), null);
});

test('from mode rejects fractional, empty, zero, and negative episode numbers', async t => {
    const ctx = setup(t);
    ctx.api.showFollowModal('Example S01E05');
    await tick();
    ctx.choose();
    ctx.find('.qbit-show-mode').value = 'from';
    for (const value of ['1.5', '', '0', '-1']) {
        ctx.find('.qbit-show-episode').value = value;
        ctx.find('.qbit-confirm').click();
        await tick();
        assert.match(ctx.find('.qbit-show-status').textContent, /whole starting season and episode/);
    }
    assert.equal(ctx.commands().filter(c => c.action === 'subscribe').length, 0);
});

test('add succeeds, follow fails, and retry does not add the torrent twice', async t => {
    let attempts = 0;
    const ctx = setup(t, { handler(command) {
        if (command?.action === 'subscribe' && ++attempts === 1) return { status: 400, body: { error: 'library is checking releases; try again shortly' } };
    } });
    ctx.api.showFollowModal('Example S01E05', 'magnet:?xt=urn:btih:123');
    await tick();
    ctx.choose();
    ctx.find('.qbit-confirm').click();
    ctx.find('.qbit-confirm').click();
    await tick();
    assert.equal(ctx.adds.length, 1);
    assert.equal(ctx.find('.qbit-confirm').textContent, 'Retry follow');
    assert.match(ctx.find('.qbit-show-status').textContent, /Torrent added/);
    ctx.find('.qbit-confirm').click();
    await tick();
    assert.equal(attempts, 2);
    assert.equal(ctx.adds.length, 1);
    assert.equal(ctx.find('.qbit-modal'), null);
});

test('failed torrent add never creates a subscription', async t => {
    const ctx = setup(t, { addOK: false });
    ctx.api.showFollowModal('Example S01E05', 'magnet:?xt=urn:btih:123');
    await tick();
    ctx.choose();
    ctx.find('.qbit-confirm').click();
    await tick();
    assert.equal(ctx.commands().filter(c => c.action === 'subscribe').length, 0);
    assert.match(ctx.find('.qbit-show-status').textContent, /Torrent was not added/);
});

test('torrent-file upload and fallback propagate success/failure to caller', async t => {
    const ctx = setup(t, { addOK: false });
    ctx.api.stubBlob({ slice: () => ({ arrayBuffer: async () => new Uint8Array([100]).buffer }) });
    assert.equal(await ctx.api.handleTorrentDownload('https://tracker/file.torrent', 'file.torrent'), false);
    ctx.api.stubBlob({ slice: () => ({ arrayBuffer: async () => new Uint8Array([60]).buffer }) });
    assert.equal(await ctx.api.handleTorrentDownload('https://tracker/file.torrent', 'file.torrent'), false);
    assert.equal(ctx.adds.length, 2);
});

test('existing show retains its scope/destination and clearly indicates an update', async t => {
    const ctx = setup(t, { state: { ...initialState, destinations: ['/media/TV', '/media/Other'], subscriptions: [
        { title, mode: 'from', destination: '/media/Other', fromSeason: 2, fromEpisode: 8, enabled: false },
    ] } });
    ctx.api.showFollowModal('Example S01E05');
    await tick();
    ctx.choose();
    assert.equal(ctx.find('.qbit-show-mode').value, 'from');
    assert.equal(ctx.find('.qbit-show-season').value, '2');
    assert.equal(ctx.find('.qbit-show-episode').value, '8');
    assert.equal(ctx.find('.qbit-show-destination').value, '/media/Other');
    assert.match(ctx.find('.qbit-show-existing').textContent, /paused/);
    assert.equal(ctx.find('.qbit-confirm').textContent, 'Update follow');
});

test('missing destinations block follow; no sources produces a visible setup message', async t => {
    const ctx = setup(t, { state: { ...initialState, destinations: [], sources: [] } });
    ctx.api.showFollowModal('Example S01E05');
    await tick();
    ctx.choose();
    assert.equal(ctx.find('.qbit-confirm').disabled, true);
    assert.match(ctx.find('.qbit-show-status').textContent, /Add a destination/);
});

test('empty catalog and query edits do not retain a previous selection', async t => {
    const ctx = setup(t, { handler: command => command?.query === 'unknown' ? { body: { titles: [] } } : undefined });
    ctx.api.showFollowModal('Example S01E05');
    await tick();
    ctx.choose();
    ctx.find('.qbit-show-query').value = 'unknown';
    ctx.find('.qbit-show-query').dispatchEvent(new ctx.w.Event('input'));
    assert.equal(ctx.find('.qbit-confirm').disabled, true);
    ctx.find('.qbit-show-search').click();
    await tick();
    assert.match(ctx.find('.qbit-show-status').textContent, /No shows found/);
});

test('out-of-order searches cannot overwrite the latest results', async t => {
    const pending = [];
    const ctx = setup(t, { handler(command, options) {
        if (command?.action === 'discover') { pending.push(options); return 'pending'; }
    } });
    ctx.api.showFollowModal('First S01E01');
    await tick();
    ctx.find('.qbit-show-query').value = 'Second';
    ctx.find('.qbit-show-query').dispatchEvent(new ctx.w.Event('input'));
    ctx.find('.qbit-show-search').click();
    await tick();
    pending[1].onload({ status: 200, responseText: JSON.stringify({ titles: [{ ...title, name: 'Second' }] }) });
    await tick();
    pending[0].onload({ status: 200, responseText: JSON.stringify({ titles: [{ ...title, name: 'First' }] }) });
    await tick();
    assert.match(ctx.find('.qbit-show-title').textContent, /Second/);
    assert.doesNotMatch(ctx.find('.qbit-show-title').textContent, /First/);
});

test('untrusted torrent and catalog names are rendered as text', async t => {
    const ctx = setup(t, { handler: command => command?.action === 'discover' ? { body: { titles: [{ ...title, name: '<img src=x onerror=alert(1)>', overview: '<script>bad</script>' }] } } : undefined });
    ctx.api.showFollowModal('<img src=x onerror=alert(1)> S01E05', 'magnet:?dn=Example');
    await tick();
    ctx.choose();
    assert.equal(ctx.find('.qbit-modal img'), null);
    assert.equal(ctx.find('.qbit-modal script'), null);
    assert.equal(ctx.find('.qbit-show-overview').textContent, '<script>bad</script>');
});

test('settings test unsaved connection, load destinations, and save credentials', async t => {
    const ctx = setup(t);
    ctx.api.showConfigModal();
    ctx.find('#qbit-cfg-daemon-url').value = 'https://new-daemon/base';
    ctx.find('#qbit-cfg-daemon-token').value = 'new-token';
    ctx.find('#qbit-cfg-daemon-token').dispatchEvent(new ctx.w.Event('input'));
    ctx.find('#qbit-act-daemon-test').click();
    await tick();
    assert.equal(ctx.requests[0].url, 'https://new-daemon/base/api/v1/library');
    assert.equal(ctx.requests[0].headers.Authorization, 'Bearer new-token');
    assert.match(ctx.find('#qbit-daemon-status').textContent, /Connected/);
    ctx.find('#qbit-cfg-daemon-destination').value = '/media/TV';
    ctx.find('#qbit-cfg-save').click();
    assert.equal(ctx.saved.get('qbit_daemon_url'), 'https://new-daemon/base');
    assert.equal(ctx.saved.get('qbit_daemon_token'), 'new-token');
    assert.equal(ctx.saved.get('qbit_daemon_destination'), '/media/TV');
});

test('normal links and window.open magnets both expose the follow action', t => {
    const ctx = setup(t);
    ctx.api.handleLink('https://tracker.example/download.php?torrent=5', { preventDefault() {}, stopPropagation() {} }, 'Example Show S01E05');
    const button = [...ctx.w.document.querySelectorAll('button')].find(b => b.textContent === 'Add & follow TV show…');
    assert.ok(button);
    button.click();
    assert.equal(ctx.find('.qbit-show-query').value, 'Example Show');
    ctx.find('.qbit-cancel').click();
    ctx.api.setupMagnetProtocolInterceptor();
    ctx.w.open('magnet:?dn=Example.Show.S01E05');
    assert.ok([...ctx.w.document.querySelectorAll('button')].find(b => b.textContent === 'Add & follow TV show…'));
});

test('disabled integration leaves normal add unchanged; menu opens setup', t => {
    const ctx = setup(t, { storage: { qbit_daemon_enabled: false } });
    ctx.api.handleLink('magnet:?dn=Example.Show.S01E05', { preventDefault() {}, stopPropagation() {} });
    assert.equal([...ctx.w.document.querySelectorAll('button')].find(b => b.textContent.includes('follow')), undefined);
    ctx.find('.qbit-cancel').click();
    ctx.menus.get('📺 Follow TV show with qbt-dl')();
    assert.ok(ctx.find('#qbit-cfg-daemon-url'));
    assert.equal(ctx.requests.length, 0);
});

test('Connect uses the entered qBittorrent credentials and remembers the returned token on Save', async t => {
    const ctx = setup(t, { storage: { qbit_daemon_token: '', qbit_daemon_enabled: false } });
    ctx.api.showConfigModal();
    ctx.find('#qbit-cfg-username').value = 'seedbox-user';
    ctx.find('#qbit-cfg-password').value = 'my existing password';
    ctx.find('#qbit-act-daemon-test').click();
    assert.equal(ctx.find('#qbit-cfg-save').disabled, true);
    await tick();
    const login = ctx.requests[0];
    assert.equal(login.url, 'http://daemon:8791/api/v1/auth/login');
    assert.deepEqual(JSON.parse(login.data), { username: 'seedbox-user', password: 'my existing password' });
    assert.equal(login.headers.Authorization, undefined);
    assert.equal(login.anonymous, true);
    assert.equal(login.redirect, 'error');
    assert.equal(ctx.requests[1].headers.Authorization, 'Bearer login-token');
    assert.equal(ctx.find('#qbit-cfg-daemon-enabled').checked, true);
    assert.equal(ctx.saved.get('qbit_daemon_token'), '');
    assert.match(ctx.find('#qbit-daemon-status').textContent, /Connected/);
    ctx.find('#qbit-cfg-save').click();
    assert.equal(ctx.saved.get('qbit_daemon_token'), 'login-token');
    assert.equal(ctx.saved.get('qbit_password'), 'my existing password');
    // Normal requests now use the stored token, not the account password.
    ctx.api.showFollowModal('Example S01E05');
    await tick();
    assert.equal(ctx.requests.filter(r => r.url.endsWith('/auth/login')).length, 1);
    assert.equal(ctx.requests.at(-1).headers.Authorization, 'Bearer login-token');
});

test('Connect reuses a saved token without sending qBittorrent credentials', async t => {
    const ctx = setup(t);
    ctx.api.showConfigModal();
    ctx.find('#qbit-act-daemon-test').click();
    await tick();
    assert.equal(ctx.requests.length, 1);
    assert.equal(ctx.requests[0].data, undefined);
    assert.equal(ctx.requests[0].headers.Authorization, 'Bearer secret');
});

test('Connect renews a rejected token once using qBittorrent login', async t => {
    const ctx = setup(t, { handler(command, request) {
        if (request.headers.Authorization === 'Bearer secret') return { status: 401 };
    } });
    ctx.api.showConfigModal();
    ctx.find('#qbit-act-daemon-test').click();
    await tick();
    assert.equal(ctx.requests.length, 3);
    assert.equal(ctx.requests[1].url, 'http://daemon:8791/api/v1/auth/login');
    assert.equal(ctx.find('#qbit-cfg-daemon-token').value, 'login-token');
});

test('changing daemon URL never sends the previous server token', async t => {
    const ctx = setup(t);
    ctx.api.showConfigModal();
    ctx.find('#qbit-cfg-daemon-url').value = 'https://other-daemon/base';
    ctx.find('#qbit-cfg-daemon-url').dispatchEvent(new ctx.w.Event('input'));
    assert.equal(ctx.find('#qbit-cfg-daemon-token').value, '');
    ctx.find('#qbit-act-daemon-test').click();
    await tick();
    assert.equal(ctx.requests[0].url, 'https://other-daemon/base/api/v1/auth/login');
    assert.equal(ctx.requests[0].headers.Authorization, undefined);
    assert.equal(ctx.requests.some(r => r.headers.Authorization === 'Bearer secret'), false);
});

for (const [label, response, pattern] of [
    ['wrong credentials', { status: 401 }, /does not match/],
    ['old daemon', { status: 404 }, /Update and restart/],
    ['rate limited', { status: 429 }, /Wait a minute/],
    ['missing server credentials', { status: 503, body: { error: 'configure a qBittorrent username and password on the daemon' } }, /configure a qBittorrent/],
    ['missing returned token', { body: {} }, /valid login token/],
    ['malformed returned token', { body: { token: 'bad\ntoken' } }, /valid login token/],
]) test(`failed login: ${label}`, async t => {
    const ctx = setup(t, { storage: { qbit_daemon_token: '' }, handler: () => response });
    ctx.api.showConfigModal();
    ctx.find('#qbit-act-daemon-test').click();
    await tick();
    assert.match(ctx.find('#qbit-daemon-status').textContent, pattern);
    assert.equal(ctx.saved.get('qbit_daemon_token'), '');
    assert.equal(ctx.requests.length, 1);
    assert.equal(ctx.find('#qbit-cfg-save').disabled, false);
});

test('blank client credentials block login before any request', async t => {
    const ctx = setup(t);
    await assert.rejects(ctx.api.loginToDaemon({ url: 'http://daemon' }, { username: '', password: '' }), /Enter your qBittorrent/);
    assert.equal(ctx.requests.length, 0);
});

test('changed connection settings discard an in-flight login result', async t => {
    let pending;
    const ctx = setup(t, { storage: { qbit_daemon_token: '' }, handler(command, request) {
        if (request.url.endsWith('/auth/login')) { pending = request; return 'pending'; }
    } });
    ctx.api.showConfigModal();
    ctx.find('#qbit-act-daemon-test').click();
    await tick();
    ctx.find('#qbit-cfg-daemon-url').value = 'http://different-daemon';
    ctx.find('#qbit-cfg-daemon-url').dispatchEvent(new ctx.w.Event('input'));
    pending.onload({ status: 200, responseText: JSON.stringify({ token: 'old-server-token' }) });
    await tick();
    assert.equal(ctx.find('#qbit-cfg-daemon-token').value, '');
    assert.match(ctx.find('#qbit-daemon-status').textContent, /Settings changed/);
    assert.equal(ctx.saved.get('qbit_daemon_token'), '');
});

test('closing settings during a token check does not subsequently send credentials', async t => {
    let pending;
    const ctx = setup(t, { handler(command, request) { pending = request; return 'pending'; } });
    ctx.api.showConfigModal();
    ctx.find('#qbit-act-daemon-test').click();
    await tick();
    ctx.find('#qbit-cfg-cancel').click();
    pending.onload({ status: 401, responseText: '{}' });
    await tick();
    assert.equal(ctx.requests.length, 1);
    assert.equal(ctx.saved.get('qbit_daemon_token'), 'secret');
});

test('proxy errors do not trigger a password login', async t => {
    const ctx = setup(t, { handler: () => ({ status: 403 }) });
    ctx.api.showConfigModal();
    ctx.find('#qbit-act-daemon-test').click();
    await tick();
    assert.equal(ctx.requests.length, 1);
    assert.equal(ctx.requests[0].data, undefined);
});

test('torrents/add responses are read correctly across qBittorrent versions', t => {
    const { api } = setup(t);
    const read = (status, responseText, statusText) => plain(api.interpretAddResponse({ status, responseText, statusText }));
    const json = body => JSON.stringify(body);
    // qBittorrent < 5.2
    assert.equal(read(200, 'Ok.').ok, true);
    assert.equal(read(200, 'Fails.').ok, false);
    // qBittorrent 5.2+ (WebAPI 2.14)
    assert.deepEqual(read(200, json({ success_count: 1, failure_count: 0, pending_count: 0, added_torrent_ids: ['abc'] })), { ok: true, pending: false });
    assert.deepEqual(read(202, json({ success_count: 0, failure_count: 0, pending_count: 1, added_torrent_ids: [] })), { ok: true, pending: true });
    assert.equal(read(200, json({ success_count: 0, failure_count: 1, pending_count: 0 })).ok, false);
    assert.equal(read(409, '').ok, false);
    // Failures carry the server's reason, stripped of HTML
    assert.match(read(415, "Error: 'x.torrent' is not a valid torrent file.").reason, /not a valid torrent/);
    assert.equal(read(400, '<html><body><h1>Bad Request</h1></body></html>').reason, 'Bad Request');
    assert.equal(read(400, '', 'Bad Request').reason, 'Bad Request');
});

test('torrent uploads go through GM as a Blob, not binary-string mode', async t => {
    const { api, requests, w } = setup(t, { handler: () => ({ body: 'Ok.' }) });
    const bytes = new Uint8Array([0x64, 0x00, 0xff, 0x65]);
    await api.qbitRequestBinary('/api/v2/torrents/add', bytes, 'XYZ');
    const req = requests.at(-1);
    assert.equal(req.binary, undefined);
    assert.ok(req.data instanceof w.Blob);
    assert.deepEqual([...new Uint8Array(await req.data.arrayBuffer())], [...bytes]);
    assert.equal(req.headers['Content-Type'], 'multipart/form-data; boundary=XYZ');
});
