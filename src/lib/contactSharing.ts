import {
  collection, deleteDoc, doc, getDocFromServer, getDocsFromServer, onSnapshot, orderBy, query, where,
  runTransaction, serverTimestamp, setDoc, writeBatch, type Firestore,
} from 'firebase/firestore';

export type SharedEntry = { id: string; body: string };

// The same snapshot has one recipient-owned ID across retries, restarts and devices.
export async function deliveryIdFor(uid: string, other: string, entry: SharedEntry, hash: (text: string) => Promise<string>) {
  const hex = await hash(JSON.stringify([uid, other, entry.id, entry.body]));
  return [hex.slice(0, 8), hex.slice(8, 12), '8' + hex.slice(13, 16),
    'a' + hex.slice(17, 20), hex.slice(20, 32)].join('-');
}

export type Contact = { uid: string; name: string; invitationToken?: string };
export type Invitation = { from: string; token: string; name: string; connected?: boolean };

const oldInviteInstructions = 'Open Chinotto → Settings → Contacts → Use an invitation.\n\n';
const invitePage = 'https://getchinotto.app/invite';
const inviteScheme = 'chinotto://invite';
const invitationParts = /^([A-Za-z0-9_-]{1,128}):([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/;

export function contactInvitationFromUrl(url: string) {
  const [base, fragment, extra] = url.trim().split('#');
  if ((base !== invitePage && base !== inviteScheme) || !fragment || extra !== undefined) return null;
  const match = invitationParts.exec(fragment);
  return match ? { from: match[1], token: match[2] } : null;
}

export function parseInvitation(value: string) {
  const linked = contactInvitationFromUrl(value);
  if (linked) return linked;
  const clean = value.trim();
  const code = clean.startsWith(oldInviteInstructions) ? clean.slice(oldInviteInstructions.length) : clean;
  const match = code.startsWith('chinotto-contact:') && invitationParts.exec(code.slice('chinotto-contact:'.length));
  if (!match) throw new Error('Paste the complete Chinotto invitation.');
  return { from: match[1], token: match[2] };
}

function contactName(value: string) {
  const name = value.trim();
  if (!name || name.length > 80) throw new Error('Enter the name your contact will see (up to 80 characters).');
  return name;
}

function contactRow(row: { id: string; get(key: string): unknown }): Contact {
  return { uid: row.id, name: String(row.get('name')), invitationToken: String(row.get('invite') ?? '') };
}

function byName(a: Contact, b: Contact) {
  return a.name.localeCompare(b.name);
}

export function watchContacts(db: Firestore, uid: string, receive: (people: Contact[]) => void, failed: () => void) {
  const ref = collection(db, 'users', uid, 'contacts');
  let revision = 0;
  let refreshing = false;
  const stop = onSnapshot(ref, { includeMetadataChanges: true }, snap => {
    if (snap.metadata.fromCache && snap.empty && !snap.metadata.hasPendingWrites) return;
    revision++;
    receive(snap.docs.map(contactRow).sort(byName));
  }, () => { revision++; failed(); });

  // Refresh independently of the live query when returning from the invitation message.
  function refresh() {
    if (document.hidden || refreshing) return;
    const start = revision;
    refreshing = true;
    void getDocsFromServer(query(ref, orderBy('name'))).then(snap => {
      if (start === revision) receive(snap.docs.map(contactRow).sort(byName));
    }).catch(() => {
      // A transient refresh failure must not discard the listener’s last good snapshot.
    }).finally(() => { refreshing = false; });
  }
  window.addEventListener('focus', refresh);
  document.addEventListener('visibilitychange', refresh);
  return () => {
    revision++;
    stop();
    window.removeEventListener('focus', refresh);
    document.removeEventListener('visibilitychange', refresh);
  };
}

// A single-use invitation can produce at most one contact. Fetch just that row
// while the sender is waiting, even if the desktop watch stream is buffered.
export async function acceptedContact(db: Firestore, uid: string, token: string) {
  const ref = collection(db, 'users', uid, 'contacts');
  const result = await getDocsFromServer(query(ref, where('invite', '==', token)));
  return result.empty ? null : contactRow(result.docs[0]);
}

export async function inviteContact(db: Firestore, uid: string, name: string, token: string) {
  await setDoc(doc(db, 'users', uid, 'contactInvites', token), {
    name: contactName(name), createdAt: serverTimestamp(),
  });
  return invitePage + '#' + uid + ':' + token;
}

export async function revokeInvitation(db: Firestore, uid: string, value: string) {
  const { from, token } = parseInvitation(value);
  if (from !== uid) throw new Error('This invitation belongs to another account.');
  await deleteDoc(doc(db, 'users', uid, 'contactInvites', token));
}

export async function previewInvitation(db: Firestore, uid: string, value: string): Promise<Invitation> {
  const invite = parseInvitation(value);
  if (invite.from === uid) throw new Error('This is your own invitation.');
  const previous = await getDocFromServer(doc(db, 'users', uid, 'contacts', invite.from));
  if (previous.exists() && previous.get('invite') === invite.token) {
    return { ...invite, name: String(previous.get('name')), connected: true };
  }
  const row = await getDocFromServer(doc(db, 'users', invite.from, 'contactInvites', invite.token)).catch(error => {
    if (error?.code === 'permission-denied') throw new Error('This invitation is unavailable. Ask for a new link.');
    throw error;
  });
  if (!row.exists()) throw new Error('This invitation is unavailable.');
  return { ...invite, name: String(row.get('name')) };
}

export async function acceptInvitation(db: Firestore, uid: string, name: string, invite: Invitation) {
  const ownName = contactName(name);
  if (invite.from === uid) throw new Error('This is your own invitation.');
  const source = doc(db, 'users', invite.from, 'contactInvites', invite.token);
  const own = doc(db, 'users', uid, 'contacts', invite.from);
  await runTransaction(db, async tx => {
    const existing = await tx.get(own);
    if (existing.exists() && existing.get('invite') === invite.token) return;
    const pending = await tx.get(source);
    if (!pending.exists()) throw new Error('This invitation is unavailable.');
    if (existing.exists()) {
      tx.delete(source);
      return;
    }
    tx.set(own, { name: pending.get('name'), invite: invite.token });
    tx.set(doc(db, 'users', invite.from, 'contacts', uid), { name: ownName, invite: invite.token });
    tx.delete(source);
  });
}

export async function removeContact(db: Firestore, uid: string, other: string) {
  const batch = writeBatch(db);
  batch.delete(doc(db, 'users', uid, 'contacts', other));
  batch.delete(doc(db, 'users', other, 'contacts', uid));
  await batch.commit();
}

export async function unblockContact(db: Firestore, uid: string, other: string) {
  await deleteDoc(doc(db, 'users', uid, 'contactBlocks', other));
}

export async function blockedContacts(db: Firestore, uid: string): Promise<Contact[]> {
  const snapshot = await getDocsFromServer(collection(db, 'users', uid, 'contactBlocks'));
  return snapshot.docs.map(row => ({ uid: row.id, name: String(row.get('name')) }));
}

export async function blockContact(db: Firestore, uid: string, person: Contact, report: boolean) {
  // The block, mutual disconnect and optional report succeed together.
  const batch = writeBatch(db);
  batch.delete(doc(db, 'users', uid, 'contacts', person.uid));
  batch.delete(doc(db, 'users', person.uid, 'contacts', uid));
  batch.set(doc(db, 'users', uid, 'contactBlocks', person.uid), { name: person.name });
  if (report) batch.set(doc(collection(db, 'users', uid, 'reports')), {
    kind: 'contact', other: person.uid, createdAt: serverTimestamp(),
  });
  await batch.commit();
}

export async function sendEntry(db: Firestore, uid: string, other: string, text: string, deliveryId: string) {
  if (!text.trim()) throw new Error('Choose a thought with text.');
  const receipt = doc(db, 'users', uid, 'contactDeliveries', deliveryId);
  try {
    return await runTransaction(db, async tx => {
      if ((await tx.get(receipt)).exists()) return 'already sent';
      // Snapshot the name established with this recipient, including when our profile name changes.
      const membership = await tx.get(doc(db, 'users', other, 'contacts', uid));
      if (!membership.exists()) throw new Error('This person is no longer in your contacts.');
      const sharedFrom = contactName(String(membership.get('name') ?? ''));
      tx.set(doc(db, 'users', other, 'entries', deliveryId), {
        text, sharedFrom, createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
      });
      tx.set(receipt, { sentAt: serverTimestamp() });
      return 'sent';
    });
  } catch (error) {
    // A concurrent retry can be evaluated as an update after the other delivery commits.
    // Only the sender's atomic receipt can confirm that outcome.
    const committed = await getDocFromServer(receipt).catch(() => null);
    if (!committed?.exists()) throw error;
    return 'already sent';
  }
}
