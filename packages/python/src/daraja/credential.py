from __future__ import annotations

import base64

from .errors import DarajaValidationError


def security_credential(initiator_password: str, certificate: str | bytes) -> str:
    """Encrypts the initiator password into Daraja's SecurityCredential: RSA with
    PKCS #1 v1.5 padding using the public key in Safaricom's certificate, then base64.

    Needs the ``cryptography`` package: ``pip install "bytegigs-daraja[credential]"``.
    Sandbox and production certificates differ.
    """
    if not initiator_password:
        raise DarajaValidationError("initiator_password", "is required")
    try:
        from cryptography import x509
        from cryptography.hazmat.primitives.asymmetric import padding
        from cryptography.hazmat.primitives.asymmetric.rsa import RSAPublicKey
    except ImportError as error:  # pragma: no cover
        raise ImportError('Install "bytegigs-daraja[credential]" to compute SecurityCredential') from error

    data = certificate.encode() if isinstance(certificate, str) else certificate
    try:
        cert = x509.load_pem_x509_certificate(data) if b"-----BEGIN" in data else x509.load_der_x509_certificate(data)
    except ValueError as error:
        raise DarajaValidationError("certificate", "is not a PEM or DER X.509 certificate") from error
    key = cert.public_key()
    if not isinstance(key, RSAPublicKey):
        raise DarajaValidationError("certificate", "does not hold an RSA public key")
    # Daraja requires PKCS #1 v1.5; OAEP would be rejected.
    encrypted = key.encrypt(initiator_password.encode(), padding.PKCS1v15())
    return base64.b64encode(encrypted).decode()
