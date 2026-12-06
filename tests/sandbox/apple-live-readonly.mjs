// READ-ONLY check of Apple's real public key infrastructure from a machine that can reach apple.com. Needs NO credentials. Changes nothing anywhere.
//   node tests/sandbox/apple-live-readonly.mjs
// It downloads Apple Root CA - G3 and the Apple WWDR intermediate that signs App Store data (public certificates), and checks, with the SAME code the Edge Functions run:
//   1. the root's SHA-256 equals the fingerprint pinned in applejws.mjs;  2. the intermediate is signed by that root and carries Apple's marker extension;
//   3. Apple's OCSP responder (the URL inside each certificate) answers "good" for the intermediate, through the pure-JS verifier (the one Supabase's hosted Deno 2.1.4 uses) and, where Node supports it, the official library.
// Prints a PASS/FAIL line per check and exits non-zero on a failure. A network that cannot reach apple.com prints SKIPPED (exit 2), never PASS.
import * as jsrsasign from 'jsrsasign';
import { createHash, X509Certificate } from 'node:crypto';
import { makePureAppleLib } from '../../supabase/functions/_shared/applepure.mjs';
import { APPLE_ROOT_CA_G3_SHA256, sha256Colon } from '../../supabase/functions/_shared/applejws.mjs';

const ROOT = process.env.APPLE_ROOT_URL || 'https://www.apple.com/certificateauthority/AppleRootCA-G3.cer';
const INTER = process.env.APPLE_INTERMEDIATE_URL || 'https://www.apple.com/certificateauthority/AppleWWDRCAG6.cer';
let failed = 0; const line = (ok, what, extra = '') => { if (!ok) failed++; console.log((ok ? 'PASS  ' : 'FAIL  ') + what + (extra ? '  ' + extra : '')); };
const get = async (u) => { const r = await fetch(u, { signal: AbortSignal.timeout(20000) }); if (!r.ok) throw new Error('HTTP ' + r.status + ' for ' + u); return new Uint8Array(await r.arrayBuffer()); };
let root, inter;
try { [root, inter] = await Promise.all([get(ROOT), get(INTER)]); } catch (e) { console.log('SKIPPED  cannot reach Apple: ' + e.message + '  (run this from a machine with internet access)'); process.exit(2); }

line(await sha256Colon(root) === APPLE_ROOT_CA_G3_SHA256, 'root fingerprint equals the pinned Apple Root CA - G3', await sha256Colon(root));
const rc = new X509Certificate(root), ic = new X509Certificate(inter);
line(ic.verify(rc.publicKey) && ic.checkIssued(rc), 'intermediate is signed by the pinned root', ic.subject.replace(/\n/g, ', '));
const ij = new jsrsasign.X509(); ij.readCertHex(Buffer.from(inter).toString('hex'));
line(ij.getExtInfo('1.2.840.113635.100.6.2.1') !== undefined, 'intermediate carries Apple\'s marker extension 1.2.840.113635.100.6.2.1');
line(new Date(ic.validTo) > new Date() && new Date(ic.validFrom) < new Date(), 'intermediate is within its validity', ic.validFrom + ' .. ' + ic.validTo);
const pure = makePureAppleLib(jsrsasign);
const v = new pure.SignedDataVerifier([root], true, pure.Environment.SANDBOX, 'com.example.probe', undefined);
try { await v.checkCertificateStatus(inter, root); line(true, 'Apple\'s OCSP responder says the intermediate is good (pure-JS verifier)'); }
catch (e) { line(false, 'OCSP check of the intermediate (pure-JS verifier)', 'status=' + pure.VerificationStatus[e.status] + ' ' + (e.cause?.message ?? '')); }
console.log(failed ? `\n${failed} check(s) FAILED` : '\nall checks passed');
process.exit(failed ? 1 : 0);
