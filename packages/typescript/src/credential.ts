import { constants, publicEncrypt, X509Certificate } from "node:crypto";
import { DarajaValidationError } from "./errors.js";

/**
 * Encrypts the initiator password into Daraja's `SecurityCredential`:
 * RSA with PKCS #1 v1.5 padding, using the public key in Safaricom's certificate,
 * then base64. Download the sandbox or production certificate from the Daraja
 * portal; they differ. The password itself never leaves your server.
 */
export function securityCredential(initiatorPassword: string, certificatePem: string | Buffer): string {
  if (!initiatorPassword) throw new DarajaValidationError("initiatorPassword", "is required");
  let publicKey;
  try {
    publicKey = new X509Certificate(certificatePem).publicKey;
  } catch {
    throw new DarajaValidationError("certificate", "is not a PEM or DER X.509 certificate");
  }
  return publicEncrypt(
    { key: publicKey, padding: constants.RSA_PKCS1_PADDING },
    Buffer.from(initiatorPassword, "utf8"),
  ).toString("base64");
}
