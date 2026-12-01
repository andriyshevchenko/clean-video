#!/usr/bin/env python3
"""Ключ підпису APK з секрету ANDROID_SIGNING_SEED (будь-який довгий текст у GitHub → Settings → Secrets).

Той самий секрет → той самий ключ і той самий сертифікат (байт у байт), тож кожна нова версія
встановлюється поверх попередньої. Сам ключ ніде не зберігається: його відтворює кожна збірка.
Пише PKCS12 у файл з аргументу; пароль - з ANDROID_KS_PASS.
"""
import datetime, hashlib, os, sys
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.serialization import pkcs12
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID

seed = os.environ.get('ANDROID_SIGNING_SEED', '')
if len(seed) < 16:
    sys.exit('ANDROID_SIGNING_SEED is missing or shorter than 16 characters')
out, password = sys.argv[1], os.environ['ANDROID_KS_PASS'].encode()

# закритий ключ P-256 = HKDF-подібне похідне від секрету (1 <= d < n)
n = 0xFFFFFFFF00000000FFFFFFFFFFFFFFFFBCE6FAADA7179E84F3B9CAC2FC632551
d = int.from_bytes(hashlib.sha512(b'clean-video-apk-signing-v1\0' + seed.encode()).digest(), 'big') % (n - 1) + 1
key = ec.derive_private_key(d, ec.SECP256R1())

name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, 'Clean Video Player')])
cert = (x509.CertificateBuilder()
        .subject_name(name).issuer_name(name)
        .public_key(key.public_key())
        .serial_number(int.from_bytes(hashlib.sha256(b'serial\0' + seed.encode()).digest()[:16], 'big') >> 1)
        .not_valid_before(datetime.datetime(2026, 1, 1, tzinfo=datetime.timezone.utc))
        .not_valid_after(datetime.datetime(2076, 1, 1, tzinfo=datetime.timezone.utc))
        # детермінований ECDSA (RFC 6979): той самий сертифікат при кожній збірці
        .sign(key, hashes.SHA256(), ecdsa_deterministic=True))

with open(out, 'wb') as f:
    f.write(pkcs12.serialize_key_and_certificates(
        b'cv', key, cert, None, serialization.BestAvailableEncryption(password)))
print('certificate sha256:', cert.fingerprint(hashes.SHA256()).hex())
