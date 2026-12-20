// Exercises the checked-in rules against a disposable local emulator only.
import { strict as assert } from 'node:assert';
import { initializeApp, deleteApp } from 'firebase/app';
import { getFirestore, connectFirestoreEmulator, doc, setDoc, getDocFromServer, serverTimestamp, deleteDoc, writeBatch, terminate } from 'firebase/firestore';
const apps = [];
function client(uid, name) {
  const app = initializeApp({projectId:'demo-chinotto'}, name);
  const db = getFirestore(app);
  connectFirestoreEmulator(db, '127.0.0.1', 18566, {mockUserToken:{sub:uid, firebase:{sign_in_provider:'google.com'}}});
  apps.push({db,app});
  return db;
}
const a = client('author','one'), old = client('author','two'), b = client('reader','three');
const entry = (db, id) => doc(db, 'users/author/entries',id);
const denied = promise => assert.rejects(promise, { code:'permission-denied' });
const sample = { text:'test', record:{history:['earlier'],link:'sample'}, sharedFrom:'Test', createdAt:serverTimestamp() };
try {
  await setDoc(entry(a,'sample'),sample);
  await getDocFromServer(entry(old,'sample'));
  await setDoc(entry(a,'sample'),{ deletedAt:serverTimestamp() });
  await denied(setDoc(entry(old,'sample'),sample,{merge:true}));
  await denied(setDoc(entry(old,'sample'),sample));
  await denied(setDoc(entry(old,'sample'),{record:sample.record},{merge:true}));
  assert.deepEqual(Object.keys((await getDocFromServer(entry(a,'sample'))).data()),['deletedAt']);
  await setDoc(entry(old,'legacy'),sample);
  await setDoc(entry(old,'legacy'),{deletedAt:serverTimestamp()},{merge:true});
  await setDoc(entry(a,'legacy'),{deletedAt:serverTimestamp()});
  assert.deepEqual(Object.keys((await getDocFromServer(entry(a,'legacy'))).data()),['deletedAt']);
  await denied(setDoc(entry(b,'uninvited'),sample));
  const invite='users/author/contactInvites/testinvite';
  await setDoc(doc(a,invite),{name:'Alex',createdAt:serverTimestamp()});
  const first='users/author/contacts/reader',second='users/reader/contacts/author';
  const accept=writeBatch(b);
  accept.delete(doc(b,invite));
  accept.set(doc(b,first),{name:'Rita',invite:'testinvite'});
  accept.set(doc(b,second),{name:'Alex',invite:'testinvite'});
  await accept.commit();
  const copy='users/reader/entries/shared';
  await setDoc(doc(a,copy),{text:'copy',sharedFrom:'Alex',createdAt:serverTimestamp(),updatedAt:serverTimestamp()});
  const disconnect=writeBatch(a);
  const block = 'users/author/contactBlocks/reader';
  disconnect.set(doc(a,block),{name:'Rita'});
  disconnect.set(doc(a,'users/author/reports/contact'),{kind:'contact',other:'reader',createdAt:serverTimestamp()});
  disconnect.delete(doc(a,first)); disconnect.delete(doc(a,second)); await disconnect.commit();
  await denied(setDoc(doc(a,copy+'2'),{text:'stopped',createdAt:serverTimestamp(),updatedAt:serverTimestamp()}));
  await denied(getDocFromServer(doc(b,block)));
  await setDoc(doc(a,invite),{name:'Alex',createdAt:serverTimestamp()});
  const reconnect = () => {
    const batch = writeBatch(b);
    batch.delete(doc(b,invite));
    batch.set(doc(b,first),{name:'Rita',invite:'testinvite'});
    batch.set(doc(b,second),{name:'Alex',invite:'testinvite'});
    return batch.commit();
  };
  await denied(reconnect());
  await deleteDoc(doc(a,block));
  await reconnect();
  await deleteDoc(entry(a,'sample'));
  assert.equal((await getDocFromServer(doc(b,copy))).get('text'),'copy');
  const report='users/author/reports/test';
  const payload={text:'reply',kind:'ai-reply',createdAt:serverTimestamp()};
  await denied(setDoc(doc(a,report),{...payload,question:'private'}));
  await setDoc(doc(a,report),payload);
  await denied(getDocFromServer(doc(b,report)));
  await deleteDoc(doc(a,report));
  console.log('PASS removal, stale writes, legacy deletion, invite, copy, disconnect, report privacy');
} finally {
  for (const {db,app} of apps) { await terminate(db); await deleteApp(app); }
}
