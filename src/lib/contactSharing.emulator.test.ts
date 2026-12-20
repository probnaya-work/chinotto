import { createHash, randomUUID } from "node:crypto";
import { deleteApp, initializeApp } from "firebase/app";
import { collection, connectFirestoreEmulator, getDocsFromServer, getFirestore, terminate } from "firebase/firestore";
import { expect, it } from "vitest";
import { acceptedContact, acceptInvitation, blockContact, deliveryIdFor, inviteContact, previewInvitation, revokeInvitation, sendEntry } from "./contactSharing";

it.skipIf(process.env.CHINOTTO_SYNC_EMULATOR_TEST !== "1")("uses a private invitation and a single attributed delivery across retries", async () => {
  const match = process.env.FIRESTORE_EMULATOR_HOST?.match(/^(?:127\.0\.0\.1|localhost):(\d+)$/);
  if (!match) throw Error("A local Firestore emulator is required");
  function client(uid: string) {
    const app = initializeApp({projectId:"demo-chinotto-sync-qa"}, uid);
    const db = getFirestore(app);
    connectFirestoreEmulator(db, "127.0.0.1", Number(match![1]), {
      mockUserToken:{sub:uid, firebase:{sign_in_provider:"google.com"}},
    });
    return { app, db, uid };
  }
  const a = client(randomUUID()), b = client(randomUUID());
  try {
    const offer = () => inviteContact(a.db, a.uid, "Alex", randomUUID());
    const revoked = await offer();
    await revokeInvitation(a.db, a.uid, revoked);
    await expect(previewInvitation(b.db, b.uid, revoked)).rejects.toThrow();
    const url = await offer();
    const token = url.split(":").at(-1)!;
    expect(await acceptedContact(a.db, a.uid, token)).toBeNull();
    await expect(previewInvitation(a.db, a.uid, url)).rejects.toThrow("own invitation");
    await acceptInvitation(b.db, b.uid, "Lucas", await previewInvitation(b.db, b.uid, url));
    expect(await acceptedContact(a.db, a.uid, token)).toMatchObject({name:"Lucas",uid:b.uid});
    const text = "The tram was empty.\nAt seven.";
    const id = await deliveryIdFor(a.uid, b.uid, {id:"tram",body:text},
      async value => createHash("sha256").update(value).digest("hex"));
    const deliver = () => sendEntry(a.db, a.uid, b.uid, text, id);
    expect(await deliver()).toBe("sent");
    expect(await deliver()).toBe("already sent");
    const rows = await getDocsFromServer(collection(b.db,"users",b.uid,"entries"));
    expect(rows.size).toBe(1);
    expect(rows.docs[0].data()).toMatchObject({text,sharedFrom:"Alex"});
    await blockContact(b.db,b.uid,{uid:a.uid,name:"Alex"},true);
    await expect(sendEntry(a.db,a.uid,b.uid,"A different thought",randomUUID())).rejects.toBeDefined();
  } finally {
    await Promise.all([a,b].map(async c => {await terminate(c.db); await deleteApp(c.app);}));
  }
}, 20000);
