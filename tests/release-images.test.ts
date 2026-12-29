// The screenshot subsystem behind the Discover rail's screenshot tier
// (VELV-430): the two URL gates (topicId, imageUrlOk), the connect-time DNS
// refusal list, the first-post HTML parse, and the ref serving paths through
// the transport seam.
// No fixture server and no real network: every fetch goes through
// setTransportForTest, and the artwork store writes into the throwaway data
// dir setup.ts provisions. sharp builds the real image bytes; every wait is
// an awaited job, never a timer.

import { type LookupOptions } from "node:dns";
import assert from "node:assert/strict";
import * as fc from "fast-check";
import { after, beforeEach, test } from "node:test";
import sharp from "sharp";
import { rmTempDir, testTempDir } from "./setup.ts";

// Isolated storage BEFORE any src module loads: the key and the data dir
// must exist before the first artwork-store write resolves its root, and a
// static import would hoist these src modules above the env lines below.
process.env.VELVARR_SECRET_KEY = "4e".repeat(32);
process.env.VELVARR_DATA_DIR = testTempDir("velvarr-release-images-");

const images = await import("../src/server/release-images.ts");
// fixture.ts statically imports src modules, so it waits for the env lines.
const { appError } = await import("./fixture.ts");

beforeEach(() => {
  images.resetImageCaches();
  images.setTransportForTest(undefined);
  images.setPageSpacingForTest(0);
});

after(() => {
  images.setTransportForTest(undefined);
  images.setPageSpacingForTest(undefined);
  rmTempDir(process.env.VELVARR_DATA_DIR);
});

const TOPIC_BASE = "https://pornolab.net/forum/viewtopic.php?t=";
const IMAGE_URL = "https://img.example/s/scene.png";
const enc = (html: string): Uint8Array => new TextEncoder().encode(html);
const postVar = (cls: string, url: string): string =>
  `<var class="${cls}" title="${url}"></var>`;
/** A page shaped like a real topic: the first post body, then a reply's own
 * post body whose images the parse must never read. ASCII only, so the
 * latin1 view a real windows-1251 page decodes to would carry it unchanged. */
/** The decoded page text exactly as the latin1 view of a real windows-1251
 * topic page carries it; transport tests wrap it in enc() for the wire. */
const topicPage = (firstPostVars: string[]): string =>
  `<html><body>` +
  `<div class="post_body">posted today${firstPostVars.join("")}</div>` +
  `<div class="post_body">a reply keeps <var class="postImg" title="https://img.example/reply.jpg"></var></div>` +
  `</body></html>`;
const pngBytes = async (): Promise<Uint8Array> =>
  new Uint8Array(
    await sharp({
      create: {
        width: 600,
        height: 400,
        channels: 3,
        background: { r: 90, g: 20, b: 40 },
      },
    })
      .png()
      .toBuffer(),
  );

// --- topicId: only the exact topic shape passes -----------------------------

test("topicId accepts the exact topic shape and returns the digits", () => {
  assert.equal(images.topicId(`${TOPIC_BASE}123`), "123");
  assert.equal(images.topicId(`${TOPIC_BASE}1`), "1");
  assert.equal(images.topicId(`${TOPIC_BASE}999999999`), "999999999");
});

test("topicId refuses every other shape", () => {
  const refused: (string | null | undefined)[] = [
    "",
    "garbage",
    null,
    undefined,
    // http, wrong host, wrong path
    "http://pornolab.net/forum/viewtopic.php?t=123",
    "https://evil.net/forum/viewtopic.php?t=123",
    "https://pornolab.net/other/viewtopic.php?t=123",
    // port and userinfo
    "https://pornolab.net:8443/forum/viewtopic.php?t=123",
    "https://user@pornolab.net/forum/viewtopic.php?t=123",
    "https://user:pass@pornolab.net/forum/viewtopic.php?t=123",
    // fragment, wrong param, extra params, missing id
    "https://pornolab.net/forum/viewtopic.php?t=123#top",
    "https://pornolab.net/forum/viewtopic.php?x=123",
    "https://pornolab.net/forum/viewtopic.php?t=123&a=b",
    "https://pornolab.net/forum/viewtopic.php?t=",
    // zero, leading zero, oversized id
    "https://pornolab.net/forum/viewtopic.php?t=0",
    "https://pornolab.net/forum/viewtopic.php?t=0123",
    "https://pornolab.net/forum/viewtopic.php?t=1234567890",
    // a 300-char URL: past the length cap no shape can rescue it
    `${TOPIC_BASE}123/${"a".repeat(280)}`,
  ];
  for (const url of refused) {
    assert.equal(images.topicId(url), null, String(url));
  }
});

// --- imageUrlOk: the guarded post-image URL shape ---------------------------

test("imageUrlOk passes https image URLs and normalizes them", () => {
  assert.equal(
    images.imageUrlOk("https://img.example/p/scene.png"),
    "https://img.example/p/scene.png",
  );
  assert.equal(
    images.imageUrlOk("https://IMG.example/p/Scene.PNG"),
    "https://img.example/p/Scene.PNG",
  );
  // The parse layer unescapes &amp; before this gate, so a decoded query
  // rides through and stays decoded.
  assert.equal(
    images.imageUrlOk("https://img.example/a.jpg?a=1&b=2"),
    "https://img.example/a.jpg?a=1&b=2",
  );
  // Dot segments normalize away.
  assert.equal(
    images.imageUrlOk("https://img.example/./a.jpg"),
    "https://img.example/a.jpg",
  );
});

test("imageUrlOk refuses every URL that must never leave the process", () => {
  const refused = [
    "",
    "javascript:alert(1)",
    "data:image/png;base64,iVBORw0KGgo=",
    "http://img.example/a.jpg",
    // IP literals, v4 and bracketed v6, mapped v4 included
    "https://192.168.1.5/a.jpg",
    "https://[::1]/a.jpg",
    "https://[::ffff:127.0.0.1]/a.jpg",
    // no-dot, .local, .internal hosts
    "https://intranet/a.jpg",
    "https://box.local/a.jpg",
    "https://svc.internal/a.jpg",
    // userinfo and port
    "https://user@img.example/a.jpg",
    "https://user:pass@img.example/a.jpg",
    "https://img.example:8443/a.jpg",
    // past the 500-char cap
    `https://${"a".repeat(490)}.example/a.jpg`,
  ];
  for (const raw of refused) {
    assert.equal(images.imageUrlOk(raw), null, raw);
  }
});

// --- isBlockedAddress: the connect-time refusal list ------------------------

test("isBlockedAddress refuses private, loopback, link-local and reserved space", () => {
  for (const addr of [
    "127.0.0.1",
    "10.1.2.3",
    "192.168.1.10",
    "169.254.3.4",
    "0.0.0.0",
    "::1",
    "fe80::1",
    // IPv4-mapped IPv6 is judged as the IPv4 it carries
    "::ffff:127.0.0.1",
  ]) {
    assert.equal(images.isBlockedAddress(addr), true, addr);
  }
});

test("isBlockedAddress passes real public addresses and refuses non-IP strings", () => {
  assert.equal(images.isBlockedAddress("93.184.216.34"), false);
  assert.equal(
    images.isBlockedAddress("2606:2800:220:1:248:1893:25c8:196"),
    false,
  );
  for (const notAnIp of ["pornolab.net", "localhost"]) {
    assert.equal(images.isBlockedAddress(notAnIp), true, notAnIp);
  }
});

// --- guardedLookup: refuse when ANY answer is blocked ------------------------

test("guardedLookup refuses empty and blocked answers, passes clean ones", async () => {
  const run = (
    answer: Error | null,
    addresses: { address: string; family: number }[] | string,
  ): Promise<unknown> => {
    let seenOptions: LookupOptions | undefined;
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    images.guardedLookup(
      "img.example",
      {},
      (err, address) => {
        if (err !== null) reject(err);
        else resolve(address);
      },
      (_hostname, options, cb) => {
        seenOptions = options;
        cb(answer, addresses);
      },
    );
    return promise.then((value) => {
      assert.equal(seenOptions?.all, true, "judged with all: true");
      return value;
    });
  };

  // An empty answer refuses: nothing resolvable is nothing connectable.
  await assert.rejects(run(null, []), /refused/);
  // One blocked address among clean ones refuses the whole answer.
  await assert.rejects(
    run(null, [
      { address: "93.184.216.34", family: 4 },
      { address: "10.0.0.9", family: 4 },
    ]),
    /refused/,
  );
  // A single blocked string answer refuses too.
  await assert.rejects(run(null, "127.0.0.1"), /refused/);
  // A clean answer passes through as the address list.
  assert.deepEqual(await run(null, [{ address: "93.184.216.34", family: 4 }]), [
    { address: "93.184.216.34", family: 4 },
  ]);
  assert.deepEqual(await run(null, "93.184.216.34"), [
    { address: "93.184.216.34", family: 4 },
  ]);
  // The resolver's own error propagates unchanged.
  await assert.rejects(run(new Error("NXDOMAIN"), []), /NXDOMAIN/);
});

// --- parseTopicImages: the first post body's post images --------------------

test("parseTopicImages reads the first post body only", () => {
  assert.equal(
    images.parseTopicImages("<html><body>no posts here</body></html>"),
    null,
    "no post_body, no images",
  );
  assert.equal(
    images.parseTopicImages(
      `<div class="post_body"><img src="https://img.example/plain.jpg"></div>` +
        `<div class="post_body"><var class="postImg" title="https://img.example/reply.jpg"></var></div>`,
    ),
    null,
    "plain img tags are not post images",
  );
  // The reply region is cut off at the second post body: its unique image
  // never wins, and a first post without vars stays imageless.
  assert.equal(
    images.parseTopicImages(
      `<div class="post_body">text only</div>` +
        `<div class="post_body">${postVar("postImg", "https://img.example/reply.jpg")}</div>`,
    ),
    null,
  );
  assert.equal(
    images.parseTopicImages(topicPage([postVar("postImg", IMAGE_URL)])),
    IMAGE_URL,
  );
});

test("parseTopicImages prefers non-aligned images over cover-style ones", () => {
  const both = topicPage([
    postVar("postImgAligned", "https://img.example/cover.jpg"),
    postVar("postImg", "https://img.example/scene.jpg"),
  ]);
  assert.equal(images.parseTopicImages(both), "https://img.example/scene.jpg");
  // With only cover-style images, the first aligned one stands in.
  assert.equal(
    images.parseTopicImages(
      topicPage([postVar("postImgAligned", "https://img.example/cover.jpg")]),
    ),
    "https://img.example/cover.jpg",
  );
});

test("parseTopicImages skips gifs, drops duplicates and unescapes entities", () => {
  assert.equal(
    images.parseTopicImages(
      topicPage([postVar("postImg", "https://img.example/anim.gif")]),
    ),
    null,
    "a gif-only first post yields nothing",
  );
  assert.equal(
    images.parseTopicImages(
      topicPage([
        postVar("postImg", "https://img.example/anim.gif"),
        postVar("postImg", "https://img.example/scene.jpg"),
      ]),
    ),
    "https://img.example/scene.jpg",
  );
  assert.equal(
    images.parseTopicImages(
      topicPage([
        postVar("postImg", "https://img.example/dup.jpg"),
        postVar("postImg", "https://img.example/dup.jpg"),
      ]),
    ),
    "https://img.example/dup.jpg",
  );
  assert.equal(
    images.parseTopicImages(
      topicPage([postVar("postImg", "https://img.example/a.jpg?a=1&amp;b=2")]),
    ),
    "https://img.example/a.jpg?a=1&b=2",
  );
  // A postImg var without a title, and a foreign var class, are skipped.
  assert.equal(
    images.parseTopicImages(
      topicPage([
        `<var class="postImg"></var>`,
        `<var class="postMsg" title="https://img.example/not-an-image.jpg"></var>`,
        postVar("postImg", IMAGE_URL),
      ]),
    ),
    IMAGE_URL,
  );
});

// --- property tier: the parse and the topic gate are total and safe ---------

test("property: parseTopicImages never throws and only returns guarded URLs", async () => {
  const piece = fc.oneof(
    fc.constant(`<div class="post_body">`),
    fc.constant(`</div>`),
    fc.constant(`<div class="post_body">tail after a reply marker`),
    fc
      .string()
      .map(
        (s) => `<var class="postImg" title="${s.replaceAll('"', "'")}"></var>`,
      ),
    fc
      .string()
      .map(
        (s) =>
          `<var class="postImgAligned" title="${s.replaceAll('"', "'")}"></var>`,
      ),
    fc.string(),
  );
  const oracle = (got: string | null): void => {
    if (got === null) return;
    // imageUrlOk is the guard every extracted URL passed at extraction
    // time; the parse layer's output must still pass it unchanged, and a
    // hostname with a dot is the human-readable part of that guard.
    assert.equal(got, images.imageUrlOk(got), got);
    const parsed = new URL(got);
    assert.equal(parsed.protocol, "https:");
    assert.ok(parsed.hostname.includes("."), got);
  };
  await fc.assert(
    fc.asyncProperty(fc.string(), async (arbitrary) => {
      oracle(images.parseTopicImages(arbitrary));
    }),
  );
  await fc.assert(
    fc.asyncProperty(fc.array(piece, { maxLength: 40 }), async (parts) => {
      const html = `<div class="post_body">${parts.join("")}</div>`;
      oracle(images.parseTopicImages(html));
    }),
  );
});

test("property: topicId round-trips through the rebuilt page URL", async () => {
  const digits = fc.integer({ min: 1, max: 999_999_999 }).map((n) => String(n));
  // Every well-shaped id is accepted and rebuilds to the same page URL.
  await fc.assert(
    fc.asyncProperty(digits, async (id) => {
      const url = `${TOPIC_BASE}${id}`;
      assert.equal(images.topicId(url), id);
      assert.equal(images.topicId(`${TOPIC_BASE}${id}`), id);
    }),
  );
  // Whatever an arbitrary string's id turns out to be, that exact id is
  // re-accepted: the fetch can always rebuild the page URL from it.
  await fc.assert(
    fc.asyncProperty(fc.string(), async (raw) => {
      const id = images.topicId(`${TOPIC_BASE}${raw}`);
      if (id === null) return;
      assert.equal(images.topicId(`${TOPIC_BASE}${id}`), id);
    }),
  );
});

// --- serving: refs, 404s, 502s and the once-only upstream fetches -----------

test("releaseImage and releaseImageSource 404 refs the server did not hand out", async () => {
  let fetches = 0;
  images.setTransportForTest(async () => {
    fetches += 1;
    throw new Error("no fetch may answer a dead ref");
  });
  // Malformed refs: wrong shape, a nonzero index, path junk.
  await assert.rejects(
    images.releaseImage("0123456789-0", 200),
    appError(404, "not_found"),
  );
  await assert.rejects(
    images.releaseImage("12-2", 200),
    appError(404, "not_found"),
  );
  await assert.rejects(
    images.releaseImageSource("../2"),
    appError(404, "not_found"),
  );
  // A well-shaped ref whose topic is not cached is equally unknown.
  await assert.rejects(
    images.releaseImage("424242-0", 200),
    appError(404, "not_found"),
  );
  assert.equal(fetches, 0, "a dead ref never reaches the network");
});

test("an upstream answer that is not a servable image is a 502, never cached", async () => {
  let imageFetches = 0;
  images.setTransportForTest(async (url) => {
    if (url === `${TOPIC_BASE}77`) {
      return {
        bytes: enc(topicPage([postVar("postImg", IMAGE_URL)])),
        contentType: "text/html",
      };
    }
    imageFetches += 1;
    return {
      bytes: enc("<html>this is not an image</html>"),
      contentType: "text/html",
    };
  });
  assert.equal(await images.loadTopicImages(`${TOPIC_BASE}77`), IMAGE_URL);
  await assert.rejects(
    images.releaseImageSource("77-0"),
    appError(502, "upstream_unavailable"),
  );
  await assert.rejects(
    images.releaseImage("77-0", 200),
    appError(502, "upstream_unavailable"),
  );
  assert.equal(
    imageFetches,
    2,
    "failed answers never enter the cache; each ask fetched again",
  );
});

test("a cached topic serves its source once and remembers the width variant", async () => {
  const png = await pngBytes();
  const pageUrls: string[] = [];
  let imageFetches = 0;
  images.setTransportForTest(async (url) => {
    if (url === `${TOPIC_BASE}77`) {
      pageUrls.push(url);
      return {
        bytes: enc(topicPage([postVar("postImg", IMAGE_URL)])),
        contentType: "text/html",
      };
    }
    imageFetches += 1;
    return { bytes: png, contentType: "image/png" };
  });
  // Primed through a host whose only difference is percent-encoding: the
  // page fetch must carry the rebuilt canonical URL, never the input.
  assert.equal(
    await images.loadTopicImages(
      "https://%70ornolab.net/forum/viewtopic.php?t=77",
    ),
    IMAGE_URL,
  );
  assert.deepEqual(pageUrls, [`${TOPIC_BASE}77`]);

  const ref = images.imageRef("77");
  assert.equal(ref, "77-0");
  const variant = await images.releaseImage(ref, 200);
  assert.equal(variant.contentType, "image/webp");
  assert.equal(variant.isVariant, true);
  assert.match(variant.hash ?? "", /^[0-9a-f]{64}$/);
  assert.equal(
    imageFetches,
    1,
    "the cold variant derived its one source fetch",
  );

  // The untouched source comes from the memory cache, width-free.
  const source = await images.releaseImageSource(ref);
  assert.equal(source.contentType, "image/png");
  assert.deepEqual(new Uint8Array(source.bytes), png);
  assert.equal(imageFetches, 1);

  // The remembered variant answers the second ask from the disk store.
  const again = await images.releaseImage(ref, 200);
  assert.equal(again.isVariant, true);
  assert.deepEqual(new Uint8Array(again.bytes), new Uint8Array(variant.bytes));
  assert.equal(
    imageFetches,
    1,
    "no second upstream fetch for a stored variant",
  );
  await images.releaseImageSource(ref);
  assert.equal(imageFetches, 1);
});

// --- politeness: shared in-flight reads --------------------------------------

test("concurrent loadTopicImages calls share one in-flight page read", async () => {
  const gate = Promise.withResolvers<void>();
  let pageFetches = 0;
  images.setTransportForTest(async (url) => {
    if (url === `${TOPIC_BASE}9`) {
      pageFetches += 1;
      await gate.promise;
      return {
        bytes: enc(topicPage([postVar("postImg", IMAGE_URL)])),
        contentType: "text/html",
      };
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  const first = images.loadTopicImages(`${TOPIC_BASE}9`);
  const second = images.loadTopicImages(`${TOPIC_BASE}9`);
  gate.resolve();
  assert.deepEqual(await Promise.all([first, second]), [IMAGE_URL, IMAGE_URL]);
  assert.equal(pageFetches, 1, "the second call joined the in-flight read");
  // The settled cache answers the next call without the transport.
  assert.equal(await images.loadTopicImages(`${TOPIC_BASE}9`), IMAGE_URL);
  assert.equal(pageFetches, 1);
});
