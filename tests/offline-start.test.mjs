/**
 * ネットにつながらないときも、アプリが起動するかの検査。
 *
 * sw.js を、にせもののブラウザの中でそのまま動かして確かめる（字面は見ない）。
 *
 * なぜ要るのか（2027-01-01 に、6 本のアプリで同時に見つかった）:
 *   ・開いたページの控えを、どのページでも './index.html' の名前で入れていた。
 *     プライバシーポリシーや利用規約を 1 回見る、404 や 503 が 1 回返る。
 *     それだけでアプリ本体の控えがそのページに入れかわり、次にネットなしで
 *     開くと、アプリではなくそのページが出た。
 *   ・起動に要る部品が先読みの一覧から抜けていた。1 回開いただけの端末と、
 *     新しい版に入れかわった直後の端末では、ネットなしだと起動しなかった。
 *   どちらも、ネットにつながっているあいだは正しく動くので、使っていても気づけない。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'sw-build.config.json'), 'utf8'));
const BASE = path.join(ROOT, config.baseDir ?? '.');
const HOME = 'https://app.example/';
const APP = 'アプリ本体';

const PAGES = fs.readdirSync(BASE).filter((f) => f.endsWith('.html') && f !== 'index.html');

/** index.html が起動のときに読む、自分のところの部品（スクリプトとスタイル）。 */
const PARTS = [...fs.readFileSync(path.join(BASE, 'index.html'), 'utf8')
  .replace(/<!--[\s\S]*?-->/g, '')
  .matchAll(/<(?:script|link)\b[^>]*>/gi)]
  .map(([tag]) => (/^<script/i.test(tag) || /\brel=["']?stylesheet/i.test(tag))
    && /\b(?:src|href)=["']([^"']+)["']/i.exec(tag)?.[1])
  .filter((url) => url && new URL(url, HOME).origin === new URL(HOME).origin);

/** sw.js を 1 つ起こす。site が配信元で、site.offline を true にすると何も届かなくなる。 */
async function startWorker() {
  const stores = new Map();
  const listeners = {};
  const site = {
    offline: false,
    app: APP,
    answer: ({ pathname }) => (pathname === '/' || pathname === '/index.html'
      ? new Response(site.app) : new Response(`${pathname} の中身`)),
  };

  const hrefOf = (target) => new URL(typeof target === 'string' ? target : target.url, HOME).href;
  class Cache {
    saved = new Map();
    async put(target, res) {
      const body = await res.text();
      this.saved.set(hrefOf(target), { body, status: res.status });
    }
    async add(target) {
      const res = await fetchSite(target);
      if (!res.ok) throw new TypeError('Request failed');
      await this.put(target, res);
    }
    async addAll(targets) { await Promise.all([...targets].map((t) => this.add(t))); }
    async match(target) {
      const hit = this.saved.get(hrefOf(target));
      return hit && new Response(hit.body, { status: hit.status });
    }
  }
  const caches = {
    open: async (name) => stores.get(name) ?? stores.set(name, new Cache()).get(name),
    keys: async () => [...stores.keys()],
    delete: async (name) => stores.delete(name),
    match: async (target) => {
      for (const cache of stores.values()) {
        const hit = await cache.match(target);
        if (hit) return hit;
      }
      return undefined;
    },
  };
  async function fetchSite(target) {
    if (site.offline) throw new TypeError('Failed to fetch');
    // 同じ出どころの答えには、ブラウザが basic という種類を付ける
    return Object.defineProperty(site.answer(new URL(hrefOf(target))), 'type', { value: 'basic' });
  }

  const self = {
    location: new URL(path.basename(config.swPath), HOME),
    registration: { scope: HOME },
    clients: { claim: async () => {}, matchAll: async () => [] },
    skipWaiting: async () => {},
    addEventListener: (type, fn) => { (listeners[type] ??= []).push(fn); },
  };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, config.swPath), 'utf8'), {
    self,
    location: self.location,
    caches,
    fetch: fetchSite,
    Request: class extends Request { constructor(target, init) { super(hrefOf(target), init); } },
    Response,
    Headers,
    URL,
    URLSearchParams,
    console,
    setTimeout,
    clearTimeout,
  });

  const fire = async (type, init) => {
    const waits = [];
    let answer;
    const event = { ...init, waitUntil: (p) => waits.push(p), respondWith: (p) => { answer = p; } };
    for (const fn of listeners[type] ?? []) fn(event);
    const res = await answer;
    await Promise.all(waits);
    // 控えを入れる仕事は、答えを返したあとも続く。終わるまで待つ
    for (let i = 0; i < 20; i += 1) await new Promise((done) => { setImmediate(done); });
    return res;
  };
  const load = async (url, mode) => {
    const res = await fire('fetch', { request: { method: 'GET', mode, url: hrefOf(url), headers: new Headers() } });
    return res?.text();
  };

  await fire('install');
  await fire('activate');
  return { site, open: (page) => load(page, 'navigate'), part: (url) => load(url, 'no-cors') };
}

test('1 回開いただけの端末でも、ネットなしで起動する', async () => {
  const { site, open, part } = await startWorker();
  site.offline = true;
  assert.equal(await open('./'), APP);
  assert.ok(PARTS.length > 0, 'index.html から部品を 1 つも読み取れていません');
  for (const url of PARTS) {
    assert.ok(await part(url).catch(() => ''), `起動に要る ${url} が、先読みの一覧にありません`);
  }
});

for (const page of PAGES) {
  test(`${page} を見たあとも、ネットなしでアプリが起動する`, async () => {
    const { site, open } = await startWorker();
    assert.equal(await open(page), `/${page} の中身`);
    site.offline = true;
    assert.equal(await open('./'), APP);
    assert.equal(await open('./index.html'), APP);
    // そのページをもう一度開いたときは、そのページかアプリが出る。ほかのページは出ない
    assert.ok([`/${page} の中身`, APP].includes(await open(page)));
  });
}

test('404 や 503 が返ったあとも、ネットなしでアプリが起動する', async () => {
  const { site, open } = await startWorker();
  const { answer } = site;
  site.answer = () => new Response('見つかりません', { status: 404 });
  await open('./no-such-page');
  site.answer = () => new Response('こみあっています', { status: 503 });
  await open('./');
  site.answer = answer;
  site.offline = true;
  assert.equal(await open('./'), APP);
});

test('新しくなったアプリを開いたら、控えも新しくなる', async () => {
  const { site, open } = await startWorker();
  site.app = '新しいアプリ本体';
  await open('./?source=pwa');
  site.offline = true;
  assert.equal(await open('./'), '新しいアプリ本体');
});
