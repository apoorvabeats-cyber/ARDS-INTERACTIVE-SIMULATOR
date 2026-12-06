# Builds one OCSP response (DER, to stdout) for a certificate of a makePki() directory (tests/db/apple-pki.mjs). Test keys only; needs python3 and the `cryptography` package.
# thisUpdate / nextUpdate are seconds relative to now, or thisUpdateAt / nextUpdateAt as absolute epoch seconds (exact boundaries).
import sys, json, datetime
from cryptography import x509
from cryptography.x509 import ocsp
from cryptography.hazmat.primitives import hashes, serialization
a = json.loads(sys.argv[1]); d = a['dir']
def cert(n): return x509.load_pem_x509_certificate(open(f'{d}/{n}.pem','rb').read())
def key(n, base=None): return serialization.load_pem_private_key(open(f'{(base or d)}/{n}.key','rb').read(), None)
which = a['which']                     # 'leaf' or 'inter'
subject = cert(which); issuer = cert('inter' if which=='leaf' else 'root')
if a.get('subjectFile'): subject = x509.load_pem_x509_certificate(open(a['subjectFile'],'rb').read())
sd = a.get('signerDir', d); sn = a.get('signer', 'ocspl' if which=='leaf' else 'ocspi')
sc = x509.load_pem_x509_certificate(open(f'{sd}/{sn}.pem','rb').read()); sk = key(sn, sd)
now = datetime.datetime.utcnow()
st = {'good': ocsp.OCSPCertStatus.GOOD, 'revoked': ocsp.OCSPCertStatus.REVOKED, 'unknown': ocsp.OCSPCertStatus.UNKNOWN}[a.get('status','good')]
def at(k, rel, dflt):
    return datetime.datetime.utcfromtimestamp(a[k]) if k in a else now + datetime.timedelta(seconds=a.get(rel, dflt))
tu = at('thisUpdateAt', 'thisUpdate', -60); nu = None if a.get('noNext') else at('nextUpdateAt', 'nextUpdate', 86400)
b = ocsp.OCSPResponseBuilder().add_response(cert=subject, issuer=issuer, algorithm=hashes.SHA256(), cert_status=st, this_update=tu, next_update=nu,
    revocation_time=(now - datetime.timedelta(days=1)) if st==ocsp.OCSPCertStatus.REVOKED else None, revocation_reason=None)
b = b.responder_id(ocsp.OCSPResponderEncoding.NAME if a.get('byName') else ocsp.OCSPResponderEncoding.HASH, sc)
if not a.get('noCerts'): b = b.certificates([sc])
h = {'sha256': hashes.SHA256(), 'sha384': hashes.SHA384(), 'sha512': hashes.SHA512(), 'sha1': hashes.SHA1()}[a.get('hash','sha384')]
sys.stdout.buffer.write(b.sign(sk, h).public_bytes(serialization.Encoding.DER))
