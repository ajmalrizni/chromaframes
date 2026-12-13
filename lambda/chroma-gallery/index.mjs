// chroma-gallery Lambda (eu-north-1)
//
// Replaces both "gallery-admin" and "update-manifest". It runs in two ways:
//   1. S3 trigger: a new file lands in uploads/ -> add it to the gallery.
//   2. Function URL: the gallery page lists, selects, tags, shuffles and
//      deletes images.
//
// Files in the bucket:
//   gallery.json  - every image, newest first, with its selected flag and tags,
//                   plus the tag list and the frame order setting. The upload
//                   order here is never changed.
//   manifest.txt  - what the frame downloads. Rebuilt from gallery.json after
//                   every change: selected images only, in upload order,
//                   shuffled, or grouped by tag.
//
// The first time it runs, gallery.json is created from the existing
// manifest.txt, with every image selected.

import {
  S3Client,
  GetObjectCommand,
  PutObjectCommand,
  DeleteObjectCommand
} from "@aws-sdk/client-s3";
import crypto from "crypto";

const s3 = new S3Client({ region: "eu-north-1" });
const BUCKET = "chroma-img";
const MANIFEST_KEY = "manifest.txt";
const GALLERY_KEY = "gallery.json";
const UPLOAD_PREFIX = "uploads/";
const MAX_ATTEMPTS = 5;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// ----------------------------
// S3 helpers
// ----------------------------

// Returns { text, etag }, or null if the object doesn't exist.
// (Without s3:ListBucket permission, S3 reports a missing object as 403.)
async function readObject(key) {
  try {
    const res = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
    return { text: await res.Body.transformToString("utf-8"), etag: res.ETag };
  } catch (err) {
    const status = err.$metadata?.httpStatusCode;
    if (err.name === "NoSuchKey" || status === 404 || status === 403) return null;
    throw err;
  }
}

// True when a conditional write failed because someone else wrote first.
function isWriteConflict(err) {
  const status = err.$metadata?.httpStatusCode;
  return status === 412 || status === 409;
}

function parseManifest(text) {
  return (text || "")
    .split("\n")
    .map(line => line.trim())
    .filter(Boolean);
}

function shuffled(list) {
  const result = [...list];
  for (let i = result.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

// ----------------------------
// Gallery state
// ----------------------------
// gallery.json looks like:
// {
//   "order": "upload",   // "upload", "shuffle" or "tags"
//   "shuffle": false,    // same as order === "shuffle"; kept for older pages
//   "tags": [{ "id": "…", "name": "Holidays" }],
//   "images": [{ "key": "uploads/abc.bmp", "selected": true, "uploadedAt": "...", "tags": ["…"] }],
//   "shuffleOrder": ["uploads/abc.bmp", ...]   // only used while shuffle is on
// }

const ORDERS = ["upload", "shuffle", "tags"];

// Fills in anything older versions of gallery.json didn't have.
function fillDefaults(state) {
  state.images ??= [];
  state.shuffleOrder ??= [];
  state.tags ??= [];
  for (const img of state.images) img.tags ??= [];
  if (!ORDERS.includes(state.order)) state.order = state.shuffle ? "shuffle" : "upload";
  state.shuffle = state.order === "shuffle";
  return state;
}

async function loadState() {
  const [galleryObj, manifestObj] = await Promise.all([
    readObject(GALLERY_KEY),
    readObject(MANIFEST_KEY)
  ]);

  const state = galleryObj
    ? JSON.parse(galleryObj.text)
    : { shuffle: false, images: [], shuffleOrder: [] };
  fillDefaults(state);

  // Anything in manifest.txt that gallery.json doesn't know about is added as a
  // selected image at the top. On the first run this imports the whole existing
  // manifest in its current (newest first) order.
  const known = new Set(state.images.map(img => img.key));
  const missing = parseManifest(manifestObj?.text).filter(key => !known.has(key));
  if (missing.length > 0) {
    state.images = [
      ...missing.map(key => ({ key, selected: true, uploadedAt: null })),
      ...state.images
    ];
  }
  for (const img of state.images) img.tags ??= [];

  return { state, etag: galleryObj?.etag ?? null };
}

// Keeps shuffleOrder in step with images. New images go in at a random spot.
function normalize(state) {
  state.shuffle = state.order === "shuffle";
  if (!state.shuffle) {
    state.shuffleOrder = [];
    return;
  }

  const keys = new Set(state.images.map(img => img.key));
  const order = [...new Set(state.shuffleOrder)].filter(key => keys.has(key));
  const placed = new Set(order);

  for (const img of state.images) {
    if (!placed.has(img.key)) {
      order.splice(crypto.randomInt(order.length + 1), 0, img.key);
    }
  }
  state.shuffleOrder = order;
}

// Every image key, grouped by tag in the order the tags are listed.
//
// Each image is placed by its tags' positions in the tag list (sorted, e.g.
// [0, 2]). Images are grouped by their first tag. Within a group, images with
// only that tag come first, and images that also have later tags come after,
// with the ones sharing the very next tag last, so they sit right before
// that tag's group. Untagged images go at the end. Ties keep upload order.
//
// Example with tags [red, blue]: 1 = red, 2 = blue, 3 = red + blue -> 1, 3, 2.
function tagOrder(state) {
  const position = new Map(state.tags.map((tag, i) => [tag.id, i]));
  const placed = state.images.map((img, uploadIndex) => ({
    key: img.key,
    uploadIndex,
    tags: [...new Set(img.tags)]
      .filter(id => position.has(id))
      .map(id => position.get(id))
      .sort((a, b) => a - b)
  }));

  const compare = (a, b) => {
    if (a.tags.length === 0 || b.tags.length === 0) {
      // untagged last
      if (a.tags.length !== b.tags.length) return a.tags.length === 0 ? 1 : -1;
      return a.uploadIndex - b.uploadIndex;
    }
    if (a.tags[0] !== b.tags[0]) return a.tags[0] - b.tags[0];
    // Same first tag: compare the rest. No other tags first, then the rest
    // in reverse, so those closest to the next tag come last.
    const restA = a.tags.slice(1);
    const restB = b.tags.slice(1);
    if (restA.length === 0 || restB.length === 0) {
      if (restA.length !== restB.length) return restA.length === 0 ? -1 : 1;
      return a.uploadIndex - b.uploadIndex;
    }
    for (let i = 0; i < Math.min(restA.length, restB.length); i++) {
      if (restA[i] !== restB[i]) return restB[i] - restA[i];
    }
    if (restA.length !== restB.length) return restB.length - restA.length;
    return a.uploadIndex - b.uploadIndex;
  };

  return placed.sort(compare).map(p => p.key);
}

function frameOrder(state) {
  if (state.order === "shuffle") return state.shuffleOrder;
  if (state.order === "tags") return tagOrder(state);
  return state.images.map(img => img.key);
}

function buildManifest(state) {
  const selected = new Set(
    state.images.filter(img => img.selected).map(img => img.key)
  );
  return frameOrder(state).filter(key => selected.has(key)).join("\n");
}

// Writes gallery.json, but only if nobody else changed it since we read it.
// Returns the new ETag.
async function saveGallery(state, etag) {
  normalize(state);
  const res = await s3.send(
    new PutObjectCommand({
      Bucket: BUCKET,
      Key: GALLERY_KEY,
      Body: JSON.stringify(state, null, 2),
      ContentType: "application/json",
      ...(etag ? { IfMatch: etag } : { IfNoneMatch: "*" })
    })
  );
  return res.ETag;
}

// Writes manifest.txt from the given state. If gallery.json changed again in
// the meantime, rewrites it from the newer version so the frame never ends up
// with an out-of-date list.
async function writeManifest(state, etag) {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    await s3.send(
      new PutObjectCommand({
        Bucket: BUCKET,
        Key: MANIFEST_KEY,
        Body: buildManifest(state),
        ContentType: "text/plain"
      })
    );

    const latest = await readObject(GALLERY_KEY);
    if (!latest || latest.etag === etag) return;
    state = fillDefaults(JSON.parse(latest.text));
    etag = latest.etag;
  }
}

// Load, apply a change, save. If something else saved in between (for
// example several uploads at once), start again from the latest version.
async function updateState(change) {
  for (let attempt = 1; ; attempt++) {
    const { state, etag } = await loadState();
    change(state);

    let newEtag;
    try {
      newEtag = await saveGallery(state, etag);
    } catch (err) {
      if (!isWriteConflict(err) || attempt >= MAX_ATTEMPTS) throw err;
      console.log(`Gallery changed while saving, retrying (attempt ${attempt})`);
      continue;
    }

    await writeManifest(state, newEtag);
    return state;
  }
}

function findImage(state, key) {
  const img = state.images.find(i => i.key === key);
  if (!img) throw new HttpError(404, "Image not found");
  return img;
}

function findTag(state, tagId) {
  const tag = state.tags.find(t => t.id === tagId);
  if (!tag) throw new HttpError(404, "Tag not found");
  return tag;
}

const MAX_TAG_NAME_LENGTH = 30;

// Trims the name and checks it's not empty, too long or already used.
function cleanTagName(state, name, ignoreTagId = null) {
  const clean = typeof name === "string" ? name.trim().replace(/\s+/g, " ") : "";
  if (!clean || clean.length > MAX_TAG_NAME_LENGTH) {
    throw new HttpError(400, `Tag names must be 1–${MAX_TAG_NAME_LENGTH} characters`);
  }
  const taken = state.tags.some(
    t => t.id !== ignoreTagId && t.name.toLowerCase() === clean.toLowerCase()
  );
  if (taken) throw new HttpError(409, "There's already a tag with that name");
  return clean;
}

// ----------------------------
// S3 trigger: new uploads
// ----------------------------
async function handleUploads(event) {
  const keys = (event.Records ?? [])
    .map(record => decodeURIComponent(record.s3.object.key.replace(/\+/g, " ")))
    .filter(key => key.startsWith(UPLOAD_PREFIX));

  if (keys.length === 0) return;

  await updateState(state => {
    const now = new Date().toISOString();
    for (const key of keys) {
      if (state.images.some(img => img.key === key)) continue;
      state.images.unshift({ key, selected: true, uploadedAt: now, tags: [] });
    }
  });

  console.log("Added to gallery:", keys);
}

// ----------------------------
// Function URL: gallery page
// ----------------------------

// Passphrase check. Off until the CHROMA_PASSPHRASE environment variable is
// set on this Lambda.
// TODO: set CHROMA_PASSPHRASE, then turn PASSPHRASE_ENABLED on in auth.js.
function isAuthorized(event) {
  const expected = process.env.CHROMA_PASSPHRASE;
  if (!expected) return true;

  const given = Buffer.from(event.headers?.["x-chroma-key"] ?? "");
  const wanted = Buffer.from(expected);
  return given.length === wanted.length && crypto.timingSafeEqual(given, wanted);
}

function jsonResponse(statusCode, body) {
  return {
    statusCode,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  };
}

function parseBody(event) {
  if (!event.body) return {};
  const raw = event.isBase64Encoded
    ? Buffer.from(event.body, "base64").toString("utf-8")
    : event.body;
  try {
    return JSON.parse(raw);
  } catch {
    throw new HttpError(400, "Body must be JSON");
  }
}

// What the gallery page gets back.
// tagOrder is every image key grouped by tag, for showing the gallery in
// that order.
function publicState(state) {
  return {
    order: state.order,
    shuffle: state.order === "shuffle",
    tags: state.tags,
    images: state.images,
    tagOrder: tagOrder(state)
  };
}

async function handleHttp(event) {
  const method = event.requestContext?.http?.method;

  if (method === "OPTIONS") return { statusCode: 200, body: "" };
  if (!isAuthorized(event)) return jsonResponse(401, { error: "Unauthorized" });

  try {
    // List every image, selected or not.
    if (method === "GET") {
      const { state } = await loadState();
      return jsonResponse(200, publicState(state));
    }

    const body = parseBody(event);

    // { action: "select", key, selected }
    // { action: "selectAll", selected, tagId? }  - every image, or every image with the tag
    // { action: "setOrder", order }             - "upload", "shuffle" or "tags"
    // { action: "shuffle", enabled }            - older pages: same as setOrder shuffle/upload
    // { action: "reshuffle" }
    // { action: "moveTag", tagId, offset }      - -1 moves the tag up the list, 1 down
    // { action: "createTag", name }
    // { action: "renameTag", tagId, name }
    // { action: "deleteTag", tagId }
    // { action: "tagImage", key, tagId, tagged }
    if (method === "POST") {
      const state = await updateState(s => {
        switch (body.action) {
          case "select":
            findImage(s, body.key).selected = Boolean(body.selected);
            break;
          case "selectAll": {
            const tagId = body.tagId ?? null;
            if (tagId !== null) findTag(s, tagId);
            for (const img of s.images) {
              if (tagId === null || img.tags.includes(tagId)) {
                img.selected = Boolean(body.selected);
              }
            }
            break;
          }
          case "createTag":
            s.tags.push({ id: crypto.randomUUID(), name: cleanTagName(s, body.name) });
            break;
          case "renameTag": {
            const tag = findTag(s, body.tagId);
            tag.name = cleanTagName(s, body.name, tag.id);
            break;
          }
          case "deleteTag":
            findTag(s, body.tagId);
            s.tags = s.tags.filter(t => t.id !== body.tagId);
            for (const img of s.images) {
              img.tags = img.tags.filter(id => id !== body.tagId);
            }
            break;
          case "tagImage": {
            const img = findImage(s, body.key);
            findTag(s, body.tagId);
            img.tags = img.tags.filter(id => id !== body.tagId);
            if (body.tagged) img.tags.push(body.tagId);
            break;
          }
          case "setOrder":
          case "shuffle": {
            const order = body.action === "shuffle"
              ? (body.enabled ? "shuffle" : "upload")
              : body.order;
            if (!ORDERS.includes(order)) throw new HttpError(400, "Unknown order");
            if (order === "shuffle" && s.order !== "shuffle") {
              s.shuffleOrder = shuffled(s.images.map(img => img.key));
            }
            s.order = order;
            break;
          }
          case "moveTag": {
            const from = s.tags.indexOf(findTag(s, body.tagId));
            const to = from + Math.sign(Number(body.offset) || 0);
            if (to < 0 || to >= s.tags.length || to === from) break;
            const [tag] = s.tags.splice(from, 1);
            s.tags.splice(to, 0, tag);
            break;
          }
          case "reshuffle":
            if (s.order !== "shuffle") throw new HttpError(400, "Shuffle is off");
            s.shuffleOrder = shuffled(s.images.map(img => img.key));
            break;
          default:
            throw new HttpError(400, "Unknown action");
        }
      });
      return jsonResponse(200, publicState(state));
    }

    // { filename } - removes the image from the gallery and the bucket.
    if (method === "DELETE") {
      const key = body.filename ?? body.key;
      if (typeof key !== "string" || !key.startsWith(UPLOAD_PREFIX)) {
        throw new HttpError(400, "Only uploaded images can be deleted");
      }

      const state = await updateState(s => {
        findImage(s, key);
        s.images = s.images.filter(img => img.key !== key);
      });

      // Delete the file only after it's gone from both lists.
      await s3.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: key }));
      return jsonResponse(200, publicState(state));
    }

    return jsonResponse(405, { error: "Method Not Allowed" });
  } catch (err) {
    if (err instanceof HttpError) {
      return jsonResponse(err.status, { error: err.message });
    }
    console.error(err);
    return jsonResponse(500, { error: "Server error" });
  }
}

export const handler = async (event) => {
  if (event.Records) return handleUploads(event);
  return handleHttp(event);
};
