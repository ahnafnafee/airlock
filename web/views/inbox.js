import {
  registerView, state, el, onInbox, onProgress, notifyStatus, pushCapable,
  pushSubscriptionStatus, onPushStatus, enableNotifications, testPush, toast,
} from '../app.js';
import { api } from '../api.js';
import { renderStrip } from '../strip.js';
import { RUNG, exportFile, saveInFolder } from '../export.js';
import { DOMAIN, MODE_SEALED, openRecord, modeOf, b64decode, kvGet, kvPut } from '../crypto.js';
import { numberedName } from '../naming.js';
import { isIOS, isStandalone } from '../ios.js';

// What a row says once a save lands. None of these is a failure: the bytes are
// on the device and their tags verified during assembly, so the only thing an
// export decides is where they went. A transfer that stayed in the app keeps its
// Save button and waits.
const REPORT = {
  [RUNG.SAVE_PICKER]: 'Saved',
  // Not 'Saved'. Clicking an anchor hands the file to the browser and returns
  // whether or not anything came of it, so this is the last thing this app
  // actually witnessed rather than a claim about where the bytes ended up.
  [RUNG.DOWNLOAD]: 'Sent to your downloads',
  [RUNG.SHARE]: 'Shared',
  [RUNG.KEEP]: 'Ready to save',
};

// Which outcomes are evidence that the file reached somewhere outside this app.
//
// Only two of the rungs come back with a receipt. The save picker resolves when
// its write has finished, and the share sheet resolves when the platform has
// taken the file. An anchor click reports nothing at all: it returns the moment
// the click is dispatched, and whether a download started, was blocked for want
// of a gesture, or was cancelled by the person watching it is not observable
// from here. Treating that as a save is how a transfer nobody kept gets cleared
// out of the one list that still knew about it.
const SAVED = new Set([RUNG.SAVE_PICKER, RUNG.SHARE]);

// Whether an outcome put the file anywhere outside this app at all.
//
// Deliberately broader than SAVED, and the two answer different questions. SAVED
// is what this app can *prove* happened, and it decides whether a row may be
// cleared. This is what probably happened, and it decides whether the button
// warns you before doing it twice: a browser download is unwitnessed, but it did
// occur, and pressing Save again after one produces a second copy the browser
// names "file (2)" rather than replacing the first. Only a declined export left
// the file exactly where it was.
export const handedOver = (rung) => rung !== RUNG.KEEP;

// The share sheet is preferred only where nothing below it reaches the operating
// system. Two conditions together say that without asking what browser this is.
// A window with no browser chrome has no downloads shelf and no address bar, so
// a file saved by an anchor can land somewhere the person cannot see. A browser
// with no save picker has no file-writing path of its own either. That pair is
// the shape of a Home Screen web app on iOS. In a tab, or in an installed window
// on a browser that has the picker, the rungs below are better and this stays
// false, which matters because a desktop share sheet offers applications rather
// than a place on disk.
//
// The decision is made here rather than inside the cascade because a share needs
// the user gesture this click is part of, and only the click knows it has one.
// Narrowed to iOS on purpose. The three conditions below describe a Home Screen
// web app on iOS, but they also describe an installed app on Android, where they
// are the wrong answer: an anchor download there is visible, lands in Downloads,
// and is named by the browser, which puts a duplicate's suffix where it belongs
// as "file (2).apk". Handing the same file to the share sheet instead lets the
// receiving app name it, and Android's own storage layer appends to the whole
// display name, extension included, producing "file.apk (2)".
//
// So the share sheet stays the rung for the platform that has nothing better,
// and Android takes the download it always had.
export function preferShare(file, nav = navigator, win = window) {
  return Boolean(isIOS(nav)
    && isStandalone(win)
    && typeof win.showSaveFilePicker !== 'function'
    && nav.canShare?.({ files: [file] }));
}

// A file that reached the operating system has arrived, and an inbox is a list
// of what has not. Leaving a saved transfer in it turns the list into a log that
// only grows and that nobody can tell apart from work still outstanding.
//
// Declined rather than deleted, because declining is per recipient: on a
// transfer sent to one device the server drops it once that device is done, and
// on one sent to all of them the others still get their copy. Deleting would
// take it from everybody the moment the first device saved it.
//
// Cleared only against a receipt, never against an attempt. A cancelled export
// is not an arrival, and neither is one whose outcome this app never saw: the
// anchor rung returns the same value whether the file was written, blocked for
// want of a gesture, or cancelled in the browser's own download UI. A row that
// stays is a row somebody can save again. A row cleared on a save that never
// happened is a file the person has to notice is missing.
export async function settleAfterSave(t, meta, rung, deps = {}) {
  if (!SAVED.has(rung)) return false;
  const decline = deps.decline || api.decline;
  const clean = deps.cleanLocalTransfer || cleanLocalTransfer;
  try {
    await decline(t.id);
  } catch (err) {
    // The file is saved either way. It simply stays listed until a later
    // reconciliation, which is a stale row rather than a lost file.
    console.warn('a saved transfer was not cleared from the inbox', err);
    return false;
  }
  await clean(t, meta, false);
  return true;
}

// Assembling and exporting, in the one place both the row's button and the
// arrival notice reach for. One copy because the two must offer the same rung:
// the export cascade spends the user gesture that started the call, and a second
// implementation would drift on which rung it reaches for and where the file
// lands. Imported here rather than at the top so the direct-transfer path stays
// out of the boot path, exactly as the rest of this module loads it.
// What a row inset from its own edges leaves for a strip. Restated from the
// stylesheet because the measurement happens here, and a strip fitted to the
// full width would overflow by exactly this much.
const ROW_PADDING = 16;

// One bit per chunk, set for every chunk this device has written. Assembly runs
// strictly in file order, so the set bits are always a prefix; the shape is a
// bitmap rather than a count because that is what the endpoint already stores,
// validates against the chunk list, and scopes to the people entitled to see it.
//
// Bit i lives in byte i>>3 at 1<<(i&7). Only this app writes and reads these, so
// the convention need only be consistent, but a reader counting bits deserves to
// know which end they start from.
export function progressBitmap(done, total) {
  const bytes = new Uint8Array((total + 7) >> 3);
  for (let i = 0; i < done; i++) bytes[i >> 3] |= 1 << (i & 7);
  return bytes;
}

// Publishing progress is a courtesy to the other devices and must never be able
// to fail a save, so every error here is swallowed. The server refuses updates
// that arrive too fast; this keeps them from being sent in the first place, so
// the common case costs no request rather than a refused one.
export function progressPublisher(transferId, put = api.putProgress, now = () => Date.now()) {
  let last = 0;
  let chunks = 0;
  const send = (bitmap) => {
    Promise.resolve().then(() => put(transferId, bitmap)).catch(() => {});
  };
  return {
    report(done, total) {
      if (!total) return;
      chunks = total;
      // The last chunk always reports, whatever the clock says, or the final
      // state another device is left looking at is whatever the last tick
      // happened to catch.
      const finished = done >= total;
      if (!finished && now() - last < 1000) return;
      last = now();
      send(progressBitmap(done, total));
    },
    // A save that stopped part way leaves nothing another device can use: a
    // retry truncates the output and starts from the first chunk, so the bytes
    // it had counted are gone. Without this the last figure it managed to
    // publish stands forever, and a row goes on reporting a file as most of the
    // way there when nothing is coming.
    //
    // Zero rather than a deletion, because the endpoint's contract is a bitmap
    // whose length matches the chunk list, and a device that has nothing is
    // exactly what all-zero says. Nothing is sent if no figure was ever
    // published; there would be nothing to take back.
    withdraw() {
      if (!chunks) return;
      last = 0;
      send(progressBitmap(0, chunks));
    },
  };
}

const POPCOUNT = new Uint8Array(256);
for (let i = 1; i < 256; i++) POPCOUNT[i] = (i & 1) + POPCOUNT[i >> 1];

export const bitsSet = (bytes) => {
  let n = 0;
  for (const b of bytes) n += POPCOUNT[b];
  return n;
};

// How far other devices have got with a transfer, in whole percents, keyed by
// transfer and device. It lives outside the rows because this view rebuilds
// every row on every nudge, and a figure that died with its element would blank
// itself each time somebody else's save happened to arrive.
const elsewhere = new Map();
// The element showing that line, per transfer on screen. Rebuilt with the rows.
const elsewhereShown = new Map();
// What each transfer's figures are measured against. Kept apart from the
// elements on purpose: an event about a transfer whose row is not currently
// drawn, because another view is open, must still be recorded rather than
// dropped, or switching to the inbox would show nothing until the next tick of
// somebody else's save.
const elsewhereChunks = new Map();

const elsewhereKey = (id, node) => `${id}:${node}`;

// One line naming every other device working on this transfer. Reads as a
// sentence rather than a bar because several devices can be saving the same
// file at once, and three bars stacked under one row is a chart nobody asked
// for.
export function elsewhereText(id, at = elsewhere) {
  const parts = [];
  for (const [key, percent] of at) {
    const cut = key.indexOf(':');
    if (key.slice(0, cut) !== id) continue;
    const node = key.slice(cut + 1);
    parts.push(percent >= 100 ? `${node} saved it` : `${node} saving ${percent}%`);
  }
  return parts.join(' · ');
}

function paintElsewhere(id) {
  const el = elsewhereShown.get(id);
  if (!el) return;
  const text = elsewhereText(id);
  el.textContent = text;
  el.hidden = text === '';
}

// Read one device's progress on one transfer. The stream said only that it
// changed; the figure comes from the endpoint that scopes it to the people
// entitled to the transfer, so a device that cannot see it learns nothing.
async function readElsewhere(id, node, get = api.getProgress) {
  const chunks = elsewhereChunks.get(id);
  if (!chunks) return;
  try {
    const bitmap = new Uint8Array(await get(id, node));
    const percent = Math.min(100, Math.floor((bitsSet(bitmap) * 100) / chunks));
    elsewhere.set(elsewhereKey(id, node), percent);
    paintElsewhere(id);
  } catch {
    // Another device's progress is a courtesy. Without it the row is exactly the
    // row it was before, which is why nothing here is reported.
  }
}

// What this device has already put somewhere, by name and by how many times.
const EXPORTED = 'exported-names';

// The name to hand the platform for the next save of this file.
//
// Asked to write a name it already has, a platform disambiguates for us, and
// Android does it by appending to the whole display name: "app.apk (2)", which
// no longer ends in .apk and is no longer recognised as one. Numbering the name
// before handing it over means the platform is given something it does not
// already have, so it writes what it was asked to and the extension survives.
//
// This is a record of what this app has saved, not of what is on disk. A page
// cannot see the downloads folder. So a file the person has since deleted is
// still counted, which offers a higher number than strictly needed. That is the
// safe direction to be wrong in: the alternative is offering a name something
// else already holds, which is the collision this exists to avoid.
//
// The count moves only once a save has actually reached somewhere, so a
// cancelled export does not burn a number and leave the next save reading (3)
// when nothing was ever written as (2).
export async function nextSaveName(name, deps = {}) {
  const get = deps.kvGet || kvGet;
  const put = deps.kvPut || kvPut;
  let seen = 0;
  try {
    seen = (await get(EXPORTED))?.[name] || 0;
  } catch {
    // Never saved before, as far as this can tell. A numbering record that will
    // not open is not a reason to refuse to save the file.
  }
  const n = seen + 1;
  return {
    name: numberedName(name, n),
    commit: async () => {
      try {
        const counts = (await get(EXPORTED)) || {};
        // Never downwards. Two saves running at once would otherwise let the
        // slower one write back the lower number it read before the other.
        counts[name] = Math.max(counts[name] || 0, n);
        await put(EXPORTED, counts);
      } catch {
        // The file is saved either way. Losing the count costs one badly
        // numbered name later, not the transfer.
      }
    },
  };
}

async function saveTransfer(transferId, meta = null, onPercent = null, batch = null) {
  const { assembleTransfer } = await import('../receive.js');
  const { transfersActive } = await import('../wake.js');
  const publish = progressPublisher(transferId);
  // A save is the longest thing this app does and the one a person is least
  // likely to sit and watch. Left alone, the device parks its radio and the
  // download stalls at a fraction of what the link can carry.
  await transfersActive(1);
  try {
    return await runSave(transferId, meta, onPercent, assembleTransfer, publish, batch);
  } catch (err) {
    // Ended without finishing, so whatever figure the other devices are showing
    // is now a claim about a file that is not arriving.
    publish.withdraw();
    throw err;
  } finally {
    await transfersActive(-1);
  }
}

async function runSave(transferId, meta, onPercent, assembleTransfer, publish, batch) {
  // The row already decrypted this transfer's metadata to draw its name, and
  // handing it over is what lets an already-assembled file reach the export
  // with no network in between. A save picker and a share sheet both spend the
  // click's gesture, and a gesture does not survive two round trips.
  const file = await assembleTransfer(transferId, {
    meta,
    onPercent: (percent, done, total) => {
      onPercent?.(percent);
      publish.report(done, total);
    },
  });
  if (batch?.folder) return saveInFolder(file, batch.folder);
  // Numbered before it is offered, so the platform is never the one deciding
  // where a copy number goes. Re-wrapping costs no memory: a File built from a
  // File references the same bytes on disk rather than reading them in.
  const plan = await nextSaveName(file.name);
  const offered = plan.name === file.name
    ? file
    : new File([file], plan.name, { type: file.type });

  // A second picker or share sheet would need another user gesture.
  const rung = await exportFile(offered, batch ? { downloadOnly: true } : { preferShare: preferShare(offered) });
  if (handedOver(rung)) await plan.commit();
  // Only where the file actually reached somewhere, which is the same evidence
  // settleAfterSave clears the row on. A cancelled export and a hand-off with
  // no receipt both leave the person still deciding, and a completion sound
  // would tell them it was over.
  if (SAVED.has(rung)) {
    import('../chime.js').then(({ chime }) => chime('saved')).catch(() => {});
  }
  return rung;
}

function humanSize(bytes) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let n = bytes, i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${n < 10 && i > 0 ? n.toFixed(1) : Math.round(n)} ${units[i]}`;
}

function ago(iso) {
  const mins = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  if (mins < 1440) return `${Math.round(mins / 60)}h ago`;
  return `${Math.round(mins / 1440)}d ago`;
}

// openMeta returns either the transfer's meta record or the reason the row
// cannot vouch for one.
//
// The mode byte decides whether the record is authenticated at all, and it
// carries no tag of its own. A plaintext record opens with no key, so its name
// and size would be whatever the writer chose, and a forged one would render as
// an ordinary row under a filename an attacker picked. Nothing in this build
// ever sends unsealed, so an unsealed record is refused and labeled with the
// words the visual spec reserves for exactly that state.
async function openMeta(mk, t) {
  const unvouched = `from ${t.sender} · sealed with a different passphrase`;
  let record;
  try {
    record = b64decode(t.meta);
  } catch {
    return { detail: unvouched };
  }
  if (modeOf(record) !== MODE_SEALED) {
    return { detail: 'Not sealed. Anyone with access to the server can read this.' };
  }
  try {
    return {
      meta: JSON.parse(new TextDecoder().decode(
        await openRecord(mk, DOMAIN.META, t.id, record))),
    };
  } catch {
    // Sealed under a different passphrase, or tampered with. Say so rather than
    // showing a name we cannot vouch for.
    return { detail: unvouched };
  }
}

// Everything a row turns on, decided before a node is built and with no document
// in reach.
//
// Two questions, independent, and each has its own authority.
//
// What to call the transfer is the sealed metadata record's answer. That record
// is uploaded before a chunk moves anywhere, so a name, a size and a picture are
// available long before the bytes are, and gating them on anything else leaves a
// row that cannot say what it is.
//
// Whether it can be saved is a question about whether the server holds every
// chunk, which is what its completeness flag says. There is one delivery path
// and it runs through the server, so that flag is the whole answer.
export async function readRow(t, mk, viewer = null) {
  const outbound = Boolean(viewer && t.sender === viewer);
  const when = ago(t.createdAt);
  const from = outbound ? `sent ${when}` : `from ${t.sender} · ${when}`;
  // The metadata record lands before the chunks do, so a transfer without one is
  // at its first instant rather than in trouble. It is the only nameless row.
  if (!t.meta) {
    return { name: 'Incomplete transfer', detail: from, saveable: false, outbound };
  }

  const { meta, detail: refusal } = await openMeta(mk, t);
  if (!meta) return { name: 'Cannot open', detail: refusal, saveable: false, outbound };

  const detail = `${humanSize(meta.size)} · ${from}`;
  const total = Array.isArray(t.cids) ? t.cids.length : 0;
  if (outbound) {
    return {
      name: meta.name,
      detail,
      meta,
      outbound: true,
      saveable: false,
      note: t.complete ? 'Sent. Available from the server.' : 'Still uploading.',
      reach: t.complete ? total : total - listLength(t.missing),
      total,
      heldAt: t.complete ? every(total) : [],
    };
  }
  if (t.complete) {
    return {
      name: meta.name, detail, meta, saveable: true, reach: total, total, heldAt: every(total),
    };
  }
  // Counted over positions rather than as the id count minus the length of the
  // missing list, which reads the same only while that list carries one entry
  // per position. A file can hold the same chunk many times, and a set of ids
  // cannot say how many positions have landed.
  const cids = Array.isArray(t.cids) ? t.cids : [];
  const missing = new Set(t.missing);
  const heldAt = cids.map((cid, i) => (missing.has(cid) ? -1 : i)).filter((i) => i >= 0);
  return {
    name: meta.name,
    detail,
    meta,
    saveable: false,
    note: `Still arriving. ${heldAt.length} of ${cids.length} chunks so far.`,
    reach: heldAt.length,
    total: cids.length,
    heldAt,
  };
}

const every = (n) => Array.from({ length: n }, (_, i) => i);
const listLength = (value) => (Array.isArray(value) ? value.length : 0);

// The server returns outbound transfers in the Inbox so their sender has a
// place to delete them. They are status rows, not received files: saving would
// have nothing to read, and declining your own send would hide the only
// lifecycle control it has.
export function rowActions({ outbound = false, saveable = false }) {
  const actions = [];
  if (!outbound && saveable) actions.push('save');
  if (!outbound) actions.push('decline');
  actions.push('delete');
  return actions;
}

// The assembled plaintext outlives a successful export so a second Save is
// immediate. Once the server confirms Delete or Decline no row can reach the
// transfer again, so that copy becomes terminal garbage.
export async function cleanLocalTransfer(t, meta, outbound, deps = {}) {
  const remove = deps.removeAssembled || (async (id) => {
    const { removeAssembled } = await import('../assemble.js');
    return removeAssembled(id);
  });
  try {
    await remove(t.id);
  } catch (err) {
    console.warn('local transfer cleanup failed', err);
  }
}

// Reconcile local ownership only after a successful Inbox read. The server is
// authoritative about which transfer ids remain reachable to this device; the
// staging layer independently distinguishes receiver stages from opaque sender
// stages, so this cannot reclaim a queued outbound file by accident.
export async function reconcileLocalTransfers(transfers, deps = {}) {
  const active = new Set(transfers.map((t) => t.id));
  // Stages are a leftover of the removed peer-to-peer path. Nothing writes one
  // any more, so this reclaims what an older version of the app left behind and
  // will find nothing once it has.
  const reconcileStages = deps.reconcileReceiverStages
    || (await import('../staging.js')).reconcileReceiverStages;
  const reconcileOutputs = deps.reconcileAssembled
    || (await import('../assemble.js')).reconcileAssembled;
  const results = await Promise.allSettled([
    reconcileStages(active),
    reconcileOutputs(active),
  ]);
  for (const result of results) {
    if (result.status === 'rejected') console.warn('terminal local data was not reconciled', result.reason);
  }
}

// A terminal click asks the server and then reclaims what this device holds. If
// the response is lost, a fresh Inbox read tells whether the mutation committed;
// when even that read is unavailable nothing local is thrown away, and the next
// successful reconciliation reclaims it if the transfer did in fact end.
export async function terminateTransfer(t, meta, outbound, mutate, deps = {}) {
  const readInbox = deps.inbox || api.inbox;
  const clean = deps.cleanLocalTransfer || cleanLocalTransfer;

  let mutationError = null;
  try {
    await mutate();
  } catch (err) {
    mutationError = err;
    let active;
    try {
      active = (await readInbox()).some((row) => row.id === t.id);
    } catch {
      return { terminal: false, uncertain: true, error: err };
    }
    if (active) return { terminal: false, uncertain: false, error: err };
  }

  await clean(t, meta, outbound);
  return { terminal: true, error: mutationError };
}

// Notifications are what makes a closed app worth closing, and the browser will
// only ask while a click is asking for it. The offer sits here because the inbox
// is where the absence is felt, and it is re-read on every refresh rather than
// decided once at mount: a device can be answered, or blocked, in another tab.
//
// A blocked device is the case that must not be silent. A page cannot prompt
// again once it has been refused, so saying nothing leaves a device permanently
// quiet with no visible reason and nothing to act on.
function renderPushOffer(host) {
  const status = notifyStatus();
  const pushes = pushCapable();
  const delivery = pushSubscriptionStatus();

  // Permission and browser support are not proof that a subscription reached
  // the server. Keep the state visible until that last step has succeeded, and
  // leave a test beside the successful state so Android delivery can be checked
  // without waiting for a real file.
  if (status === 'on' && pushes) {
    host.hidden = false;
    if (delivery === 'on') {
      const test = el('button', { class: 'ghost', type: 'button' }, 'Test notification');
      test.addEventListener('click', async () => {
        test.disabled = true;
        test.textContent = 'Sending';
        if (await testPush()) {
          test.textContent = 'Sent';
          toast('Test notification sent. Android should show it now.');
        } else {
          toast('The test notification was not accepted. Register push again.');
          renderPushOffer(host);
        }
      });
      host.replaceChildren('Background notifications are on. ', test);
      return;
    }
    if (delivery === 'checking' || delivery === 'unknown') {
      host.replaceChildren('Checking background notifications…');
      return;
    }
    const retry = el('button', { class: 'ghost', type: 'button' }, 'Register again');
    retry.addEventListener('click', async () => {
      retry.disabled = true;
      await enableNotifications();
      renderPushOffer(host);
    });
    host.replaceChildren('Notifications are allowed, but this device is not registered'
      + ' for background delivery. ', retry);
    return;
  }
  host.hidden = false;

  // Notifications work, but only while Airlock is running. Said plainly rather
  // than left to be discovered, because the difference only shows up as a file
  // that arrived hours ago and never announced itself.
  if (status === 'on') {
    host.replaceChildren('Notifications are on. This browser can only announce a'
      + ' file while Airlock is open, so leave it running in a tab to hear about'
      + ' arrivals.');
    return;
  }

  // Nothing a click can fix. Saying so is the point: an offer that silently
  // omits itself is indistinguishable from a broken one.
  if (status === 'unavailable') {
    host.replaceChildren('This browser cannot show notifications. Arrivals appear'
      + ' in this list, and in a notice on screen, while Airlock is open.');
    return;
  }

  // A page cannot prompt again once refused, so this one points at the switch.
  if (status === 'blocked') {
    host.replaceChildren('This device stays quiet when a file arrives.'
      + ' Notifications are blocked for this site, and only your browser'
      + ' settings can turn them back on.');
    return;
  }

  const go = el('button', { class: 'ghost', type: 'button' }, 'Turn on notifications');
  go.addEventListener('click', async () => {
    go.disabled = true;
    await enableNotifications();
    renderPushOffer(host);
  });
  host.replaceChildren(pushes
    ? 'Files arrive whether or not this app is open. '
    : 'Get told when a file arrives while Airlock is open. ', go);
}

export async function runBatch(items, action, progress, deps = {}) {
  const save = deps.save || saveTransfer;
  const settle = deps.settle || settleAfterSave;
  const decline = deps.decline || api.decline;
  const terminate = deps.terminate || terminateTransfer;
  const win = deps.win || window;
  const saving = action === 'save';
  if (!saving) {
    if (action !== 'remove') throw new Error('Unknown inbox action');
    if (!win.confirm(`Remove all ${items.length} incoming files from your inbox? `
      + "You won't be able to save them here again. Other recipients keep their copies.")) return;
  }
  const folder = saving && typeof win.showDirectoryPicker === 'function'
    ? await win.showDirectoryPicker({ mode: 'readwrite' }) : null;
  let completed = 0;
  let downloads = 0;
  let failed = 0;
  for (const [index, { id, meta }] of items.entries()) {
    const label = `${saving ? 'Saving' : 'Removing'} ${index + 1} of ${items.length}`;
    progress(label);
    try {
      if (saving) {
        const rung = await save(id, meta, (percent) => progress(`${label} · ${percent}%`), { folder });
        if (rung === RUNG.DOWNLOAD) downloads++;
        else if (await settle({ id }, meta, rung)) completed++;
        else failed++;
      } else {
        const result = await terminate({ id }, meta, false, () => decline(id));
        if (result.terminal) completed++;
        else failed++;
      }
    } catch {
      failed++;
    }
  }
  return [
    completed && `${saving ? 'Saved' : 'Removed'} ${completed}.`,
    downloads && `Requested ${downloads} download${downloads === 1 ? '' : 's'}. Check your downloads before removing files.`,
    failed && `${failed} could not be confirmed. Check your inbox.`,
  ].filter(Boolean).join(' ');
}

registerView('inbox', 'Inbox', (panel) => {
  const list = el('ul', { class: 'rows' });
  const ask = el('p', { class: 'muted notice', hidden: true });
  const saveAll = el('button', { class: 'ghost', type: 'button' }, 'Save all');
  const removeAll = el('button', { class: 'ghost', type: 'button' }, 'Remove all');
  const controls = el('div', { class: 'actions inbox-actions', hidden: true }, saveAll, removeAll);
  const status = el('p', { class: 'muted', role: 'status', hidden: true });
  let incoming = [];
  let deferRefresh = false;
  let individual = 0;
  function updateControls() {
    saveAll.hidden = incoming.filter((item) => item.saveable).length < 2;
    controls.hidden = incoming.length < 2;
    saveAll.disabled = removeAll.disabled = list.inert || individual > 0;
  }
  async function individualAction(run) {
    if (list.inert) return;
    individual++;
    updateControls();
    try {
      await run();
    } finally {
      individual--;
      updateControls();
    }
  }
  async function batch(action) {
    if (list.inert || individual) return;
    const items = incoming.filter((item) => action === 'remove' || item.saveable);
    deferRefresh = true;
    list.inert = true;
    updateControls();
    const report = (text) => {
      status.hidden = !text;
      status.textContent = text || '';
    };
    try {
      report(await runBatch(items, action, report));
    } catch (err) {
      report(err.name === 'AbortError' ? '' : `Could not save files. ${err.message}`);
    } finally {
      deferRefresh = false;
      try {
        await refresh();
      } finally {
        list.inert = false;
        updateControls();
      }
    }
  }
  saveAll.addEventListener('click', () => batch('save'));
  removeAll.addEventListener('click', () => batch('remove'));
  panel.append(
    el('h2', {}, 'Inbox'),
    el('p', { class: 'muted' }, 'Waiting on your server. Saving a file clears it.'),
    ask,
    controls,
    status,
    list);
  renderPushOffer(ask);
  onPushStatus(() => renderPushOffer(ask));

  // Which refresh owns the list. Rows are built before anything on screen is
  // touched, and a run that is overtaken while awaiting drops its work rather
  // than appending it under a newer one's. Two triggers can now land in the same
  // turn, and the interleaved alternative shows every row twice.
  let generation = 0;
  // The object URLs currently attached to rows on screen. Released when the rows
  // they belong to are replaced, and never before, because revoking a URL an
  // <img> is still using can blank it.
  // Which transfers were already saveable the last time this view looked. Null
  // until the first refresh has run, which is what separates "arrived just now"
  // from "was already here when the page opened".
  let prompted = null;
  let showing = [];
  const release = (urls) => {
    for (const url of urls) {
      try { URL.revokeObjectURL(url); } catch { /* already gone */ }
    }
  };

  refresh();
  // The nudge says only that something changed, so the list is re-read rather
  // than patched from the event.
  onInbox(() => { if (!deferRefresh) refresh(); });
  // Deliberately not a refresh. Another device ticking along with a save changes
  // one line on one row, and rebuilding the list would re-decrypt every name and
  // remint every thumbnail several times a second for the duration of somebody
  // else's download.
  onProgress((id, node) => readElsewhere(id, node));

  async function refresh() {
    // Re-read rather than trusted from mount time. Permission can change in
    // browser settings, or in another tab, with nothing to tell this page about
    // it, and the answer decides whether this device can be reached at all.
    renderPushOffer(ask);
    const mine = ++generation;
    let transfers;
    try {
      transfers = await api.inbox();
    } catch (err) {
      if (mine !== generation) return;
      // An empty list would read as an empty inbox, which is a different fact.
      incoming = [];
      updateControls();
      list.replaceChildren(el('li', { class: 'bad' }, `The inbox did not load. ${err.message}`));
      return;
    }

    if (mine !== generation) return;
    try {
      await reconcileLocalTransfers(transfers);
    } catch (err) {
      // Rendering the authoritative list still matters when local reclamation
      // is temporarily unavailable. A later successful refresh retries it.
      console.warn('local transfers were not reconciled', err);
    }

    if (transfers.length === 0) {
      if (mine !== generation) return;
      incoming = [];
      updateControls();
      list.replaceChildren(el('li', { class: 'muted' },
        'Nothing waiting. Anything sent from another device lands here.'));
      return;
    }

    // Every thumbnail is a fresh object URL, and this view repaints on every
    // nudge. Without releasing them the decoded image behind each one is held
    // for the life of the page, once per repaint per row.
    const minted = [];
    const rows = [];
    const candidates = [];
    // The elements are about to be replaced, and a figure kept for a transfer
    // that has left the list would otherwise be held for the life of the page.
    elsewhereShown.clear();
    const listed = new Set(transfers.map((t) => t.id));
    for (const key of [...elsewhere.keys()]) {
      if (!listed.has(key.slice(0, key.indexOf(':')))) elsewhere.delete(key);
    }
    for (const id of [...elsewhereChunks.keys()]) {
      if (!listed.has(id)) elsewhereChunks.delete(id);
    }
    for (const t of transfers) {
      rows.push(await row(t, minted, candidates));
    }
    const ready = candidates.filter((item) => item.saveable);
    // Only what became ready while this view was watching. The first refresh
    // seeds the set instead of announcing it, because everything already in the
    // inbox at boot arrived before anyone was here to be told, and a stack of
    // notices for old transfers on every reload is noise rather than news.
    const announce = prompted === null ? [] : ready.filter((r) => !prompted.has(r.id));
    prompted = new Set(ready.map((r) => r.id));
    for (const { id, name, meta } of announce) {
      toast('Ready to save.', {
        from: name,
        action: {
          label: 'Save',
          // The notice hands over its own button so a save started from here
          // reports into the thing that was pressed, rather than going quiet
          // for as long as the file is large.
          run: (go) => individualAction(() =>
            saveTransfer(id, meta, (percent) => { go.textContent = `Saving ${percent}%`; })
              .then((rung) => settleAfterSave({ id }, meta, rung).then(() => refresh()))
              .catch((err) => toast(`Could not save. ${err.message}`, { from: name }))),
        },
      });
    }
    if (mine !== generation) {
      // This run lost the race and its rows will never be attached, so nothing
      // else will ever release what it minted.
      release(minted);
      return;
    }
    const outgoing = showing;
    incoming = candidates;
    updateControls();
    showing = minted;
    list.replaceChildren(...rows);
    // After the swap: revoking a URL still attached to an <img> in the document
    // can blank it on some engines.
    release(outgoing);
  }

  async function row(t, minted, candidates) {
    const presentation = await readRow(t, state.mk, state.me?.node);
    const { name, detail, meta, saveable, note, reach, total, heldAt } = presentation;
    const allowedActions = new Set(rowActions(presentation));
    // Recorded where the decision is already made, so the arrival notice and the
    // row's own Save button can never disagree about whether a file is ready.
    if (allowedActions.has('decline')) {
      candidates.push({ id: t.id, name, meta, saveable: allowedActions.has('save') });
    }

    // Carried by the same record as the name, so it appears with the name rather
    // than waiting on the bytes.
    let thumbEl = null;
    if (meta && t.thumb) {
      try {
        const record = b64decode(t.thumb);
        // The same rule the metadata follows. A plaintext record carries no
        // authentication tag, so a forged one would render as this transfer's
        // own picture. Only a sealed thumbnail is shown.
        if (modeOf(record) === MODE_SEALED) {
          const bytes = await openRecord(state.mk, DOMAIN.THUMB, t.id, record);
          const url = URL.createObjectURL(new Blob([bytes], { type: 'image/jpeg' }));
          minted.push(url);
          thumbEl = el('img', { class: 'thumb', src: url, alt: '', loading: 'lazy' });
        }
      } catch {
        // A thumbnail that will not open is not worth reporting: the row is
        // still useful without it.
      }
    }

    const detailNode = el('div', { class: 'data muted' }, detail);
    const noteNode = note ? el('div', { class: 'data muted' }, note) : null;
    // What the other devices are doing with this same transfer. Its own line
    // rather than part of the detail, because the detail belongs to this device
    // and the two change for entirely unrelated reasons.
    const elsewhereNode = el('div', { class: 'data muted', hidden: true });
    elsewhereShown.set(t.id, elsewhereNode);
    elsewhereChunks.set(t.id, t.chunkCount);
    // Seeded from what the server already knows, not just from events yet to
    // arrive. A save that finished before this page was opened, or while
    // another view was on screen, has no event coming, and without this the row
    // would stay silent about a file that has already landed elsewhere.
    for (const [node, count] of Object.entries(t.saved || {})) {
      if (!t.chunkCount) continue;
      elsewhere.set(elsewhereKey(t.id, node),
        Math.min(100, Math.floor((count * 100) / t.chunkCount)));
    }
    paintElsewhere(t.id);

    const actions = el('div', { class: 'actions' });
    // Every row offers the same three words, so a screen reader announces "Save,
    // Decline, Delete" over and over with nothing to say which file is which.
    // The visible label stays short because the name is already above it; the
    // accessible name carries the file, because a control read out of its row
    // has no name above it.
    const about = (verb) => `${verb} ${name}`;
    const terminalAction = async (verb, mutate) => {
      let outcome;
      try {
        outcome = await terminateTransfer(t, meta, presentation.outbound, mutate);
      } catch (err) {
        detailNode.textContent = `Could not ${verb}. ${err.message}`;
        detailNode.className = 'data bad';
        return;
      }
      if (!outcome.terminal) {
        detailNode.textContent = outcome.uncertain
          ? `Could not confirm ${verb}. Local cleanup will reconcile when the inbox reconnects.`
          : `Could not ${verb}. ${outcome.error.message}`;
        detailNode.className = 'data bad';
        return;
      }
      await refresh();
    };
    if (allowedActions.has('save')) {
      // Save assembles on this device and runs the export cascade, rather than
      // navigating to the service worker's download route. That route is a fine
      // rung where it works and a dead end where it does not, and which of those
      // a browser is cannot be detected. Assembling first makes the outcome
      // reportable and the action repeatable.
      // Whether this row has already put the file somewhere. A transfer that
      // reached a rung with no receipt keeps its row and its button, which is
      // the only way to retry a hand-off nobody witnessed, but a button that
      // still reads Save is indistinguishable from one that has never been
      // pressed. Pressing it again is a second download, and the browser names
      // that one "file (2)" rather than replacing the first.
      let exported = false;
      const save = el('button', {
        class: 'ghost', type: 'button', 'aria-label': about('Save'),
        onclick: () => individualAction(async () => {
          // A save runs for as long as the file is large, and a second one
          // started underneath it would decrypt the same chunks twice.
          save.disabled = true;
          // Decrypting a large transfer runs for minutes, and until it lands
          // nothing about the row changes. A greyed button is what a broken one
          // looks like, so the row says what it is doing and how far it has got.
          save.textContent = 'Saving';
          detailNode.textContent = 'Saving';
          detailNode.className = 'data muted';
          try {
            const rung = await saveTransfer(t.id, meta, (percent) => {
              detailNode.textContent = `Saving ${percent}%`;
            });
            detailNode.textContent = REPORT[rung];
            detailNode.className = 'data muted';
            exported = exported || handedOver(rung);
            await settleAfterSave(t, meta, rung);
          } catch (err) {
            detailNode.textContent = `Could not save. ${err.message}`;
            detailNode.className = 'data bad';
          } finally {
            // The button comes back whatever happened. A share sheet or a save
            // picker needs a user gesture, and a long first assembly spends the
            // one this click carried; the second tap finds the file already
            // assembled and reaches the operating system with its gesture
            // intact. A saved file is also worth saving again somewhere else.
            save.disabled = false;
            save.textContent = exported ? 'Save again' : 'Save';
          }
        }),
      }, 'Save');
      actions.append(save);
    }
    // Delete removes a transfer for everyone. Decline removes it for you, and
    // the server deletes it once every addressee has refused. Both are offered,
    // because a refusal available only from a notification would be missing
    // wherever the notification was dismissed.
    if (allowedActions.has('decline')) {
      actions.append(el('button', {
        class: 'ghost', type: 'button', 'aria-label': about('Decline'),
        onclick: () => individualAction(() => terminalAction('decline', () => api.decline(t.id))),
      }, 'Decline'));
    }
    actions.append(el('button', {
      class: 'ghost', type: 'button', 'aria-label': about('Delete'),
      onclick: () => individualAction(() => terminalAction('delete', () => api.deleteTransfer(t.id))),
    }, 'Delete'));

    // The row's divider is the transfer's own composition. Green is what this
    // device can already assemble from, whichever side it came from, and the
    // rest is a hairline. Reading down the list therefore shows which arrivals
    // are whole and which are still filling, without a number per row.
    //
    // Drawn only where it says something. A transfer with no chunk list yet has
    // nothing to report, and a rule that is always full would be decoration.
    const li = el('li', {},
      // Flattened away when there is none, so a row without a thumbnail keeps
      // exactly the shape it had.
      thumbEl || [],
      // The text block absorbs the row's free space so the thumbnail stays
      // against the name it belongs to rather than drifting to the far side.
      el('div', { class: 'rowtext' },
        el('div', { class: 'name' }, name), detailNode, elsewhereNode, noteNode || []),
      actions);
    // Only while it has something to say. A transfer whose every chunk is here
    // draws a solid bar, which is the same picture for "complete" as a filled
    // progress bar and sits under a line that already says so. The strip earns
    // its place when it shows what is still missing and where.
    if (total > 0 && (reach ?? 0) < total) {
      const strip = renderStrip(li, total, {
        seam: true,
        label: `${reach} of ${total} chunks here`,
        // The list is attached and the row is not, so this is the only element
        // in reach that can say how wide a segment may be. Less the padding the
        // row puts either side of it.
        width: Math.max(0, list.clientWidth - ROW_PADDING * 2),
      });
      strip.setAll('pending');
      for (const i of heldAt || []) strip.set(i, 'held');
    }
    return li;
  }
});
