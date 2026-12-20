import { getAuth } from 'firebase/auth';
import { addDoc, collection, serverTimestamp } from 'firebase/firestore';
import { getFunctions, httpsCallable } from 'firebase/functions';
import { getOrInitApp, getOrInitFirestore } from './desktopFirestoreSync';
import { canSyncOnDesktopDevice } from './syncDevices';
import { isFirebaseSyncConfigured } from './firebaseConfig';

export type Allowance = {
  remaining: number;
  inFlight: number;
  limit: number;
  pro: boolean;
  proLimit: number;
  resetsAt: string;
};
export type ThoughtAnswer = { answer: string; truncated: boolean; allowance?: Allowance };
type Request = { question: string; context: string } | { mode: 'status' };

function valid(value: Allowance | undefined): value is Allowance {
  return !!value && typeof value.pro === 'boolean' && Number.isSafeInteger(value.limit)
    && value.limit > 0 && Number.isSafeInteger(value.remaining) && value.remaining >= 0
    && value.remaining <= value.limit && Number.isSafeInteger(value.proLimit) && value.proLimit >= value.limit
    && Number.isSafeInteger(value.inFlight) && value.inFlight >= 0 && Number.isFinite(Date.parse(value.resetsAt));
}

export class QuestionLimit extends Error {
  constructor(readonly allowance: Allowance) { super('Monthly question limit reached.'); }
}

async function request<T>(uid: string, body: Request) {
  if (!isFirebaseSyncConfigured()) throw new Error('Online answers are unavailable in this build.');
  const auth = getAuth(getOrInitApp());
  await auth.authStateReady();
  const user = auth.currentUser;
  if (!user || user.uid !== uid || !canSyncOnDesktopDevice(uid)) {
    throw new Error('Sign in to Chinotto in Sync settings to ask a question.');
  }
  const call = httpsCallable<Request, T>(
    getFunctions(getOrInitApp(), 'europe-west1'),
    import.meta.env.VITE_CHINOTTO_AI_TESTFLIGHT === '1' ? 'askThoughtTestFlight' : 'askThought', { timeout: 'mode' in body ? 15000 : 100000 },
  );
  try {
    const { data } = await call(body);
    if (user !== auth.currentUser || !canSyncOnDesktopDevice(uid)) throw new Error('Account changed');
    return data;
  } catch (error) {
    const { code, details } = error as { code?: string; details?: { allowance?: Allowance } };
    if (code === 'functions/resource-exhausted') {
      if (valid(details?.allowance)) throw new QuestionLimit(details.allowance);
      throw new Error('Chinotto’s monthly AI budget has been reached. Try again next month.');
    }
    if (code === 'functions/failed-precondition') throw new Error('No answer was returned. Try rephrasing the question.');
    if (code === 'functions/invalid-argument' && !('mode' in body)) throw new Error('Shorten the question or thought and try again.');
    throw new Error('Could not reach Ask with AI. Check your connection and try again.');
  }
}

export async function questionAllowance(uid: string) {
  const status = await request<Allowance>(uid, { mode: 'status' });
  if (!valid(status)) throw new Error('Could not check your questions. Try again.');
  return status;
}

export async function askThought(uid: string, question: string, context: string): Promise<ThoughtAnswer> {
  const result = await request<ThoughtAnswer>(uid, { question, context });
  if (typeof result?.answer !== 'string' || !result.answer.trim()) throw new Error('Empty answer');
  if (!valid(result.allowance)) throw new Error('Could not verify the remaining questions.');
  return result;
}

export async function reportReply(uid: string, reply: string) {
  const user = getAuth(getOrInitApp()).currentUser;
  if (!user || user.uid !== uid || !canSyncOnDesktopDevice(uid) || !reply.trim()) throw new Error('Cannot send report');
  await addDoc(collection(getOrInitFirestore(), 'users', user.uid, 'reports'), {
    kind: 'ai-reply', text: reply, createdAt: serverTimestamp(),
  });
}
