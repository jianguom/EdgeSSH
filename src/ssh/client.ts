import {
  SSH_MSG_CHANNEL_CLOSE,
  SSH_MSG_CHANNEL_REQUEST,
  SSH_MSG_CHANNEL_DATA,
  SSH_MSG_CHANNEL_EOF,
  SSH_MSG_CHANNEL_EXTENDED_DATA,
  SSH_MSG_CHANNEL_FAILURE,
  SSH_MSG_CHANNEL_OPEN_CONFIRMATION,
  SSH_MSG_CHANNEL_OPEN_FAILURE,
  SSH_MSG_CHANNEL_SUCCESS,
  SSH_MSG_CHANNEL_WINDOW_ADJUST,
  SSH_MSG_DEBUG,
  SSH_MSG_DISCONNECT,
  SSH_MSG_EXT_INFO,
  SSH_MSG_GLOBAL_REQUEST,
  SSH_MSG_IGNORE,
  SSH_MSG_KEXINIT,
  SSH_MSG_KEX_ECDH_REPLY,
  SSH_MSG_NEWKEYS,
  SSH_MSG_REQUEST_FAILURE,
  SSH_MSG_REQUEST_SUCCESS,
  SSH_MSG_SERVICE_ACCEPT,
  SSH_MSG_SERVICE_REQUEST,
  SSH_MSG_UNIMPLEMENTED,
  SSH_MSG_USERAUTH_FAILURE,
  SSH_MSG_USERAUTH_INFO_REQUEST,
  SSH_MSG_USERAUTH_SUCCESS,
  type SSHConnectionConfig,
  type SSHPacket,
  type SessionKeys,
} from '../types';
import { isSSH2Identification, SSHTransport } from './transport';
import { SSHPacketBuilder, SSHPacketParser, nextSequenceNumber } from './packet';
import { KEXInitBuilder, filterExtInfo, negotiate, parseKEXInit, parseServerSigAlgs } from './kex';
import {
  KEX_ALGORITHM_ECDH_NISTP256,
  KEX_ALGORITHM_MLKEM768X25519_SHA256,
  getCipherSpec,
  getMacSpec,
  isCurve25519KEXAlgorithm,
} from './algorithms';
import { ECDHKeyExchange } from './kex-ecdh';
import { Curve25519KeyExchange, type Curve25519KeyPair } from './kex-curve25519';
import { MlKem768X25519KeyExchange, type MlKem768X25519KeyPair } from './kex-mlkem768x25519';
import { KeyDerivation } from './keys';
import { SSHAESCTRCipher, SSHAESGCMCipher, SSHHMAC } from './crypto';
import { SSHAuth } from './auth';
import { SSHChannel, type ChannelDataChunk } from './channel';
import { classifyHostKey } from './host-key';
import { COMPOSITE_HOST_KEY, verifyCompositeHostSignature } from './host-key-composite';
import { concat, encodeString, encodeUint32, readUint32, toBufferSource } from './utils';
import type { SSHDuplex } from './duplex';
import { SSHChannelStream } from './channel-stream';

type Cipher = SSHAESGCMCipher | SSHAESCTRCipher;

// 凭据或主机信任已被拒绝时，重复连接不能解决问题，还可能触发远端账户锁定。
export class SSHAuthDefectError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SSHAuthDefectError';
  }
}

export class SSHKeyExchangeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SSHKeyExchangeError';
  }
}

type Phase = 'version' | 'kex' | 'auth' | 'authenticated' | 'closed';
export type SSHCredentials = Pick<SSHConnectionConfig,
  'host' | 'port' | 'username' | 'authMethod' | 'password' | 'privateKey' | 'keyPassphrase' | 'expectedFingerprint'>;

export interface SSHClientEvents {
  status?(event: string, message: string): void;
  hostKey?(fingerprint: string, keyType: string, trusted: boolean): Promise<boolean>;
  disconnected?(error?: unknown, event?: string): void;
}

export type SessionChannelEvent =
  | { type: 'open' | 'rejected' | 'success' | 'failure' | 'window' | 'eof' | 'close' }
  | { type: 'data' | 'stderr'; output: Uint8Array }
  | { type: 'exit-status'; code: number }
  | { type: 'exit-signal'; signal: string };

type SessionHandler = (channel: SSHChannel, event: SessionChannelEvent) => Promise<void>;

const LOCAL_WINDOW_THRESHOLD = 512 * 1024;
const MAX_VERSION_BYTES = 8192;
const KEEPALIVE_NAME = new TextEncoder().encode('keepalive@openssh.com');

export class SSHClient {
  private readonly decoder = new TextDecoder();
  private readonly transport = new SSHTransport();
  private readonly parser = new SSHPacketParser();
  private phase: Phase = 'version';
  private versionBuffer = new Uint8Array();
  private writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
  private sendSequence = 0;
  private sendChain: Promise<void> = Promise.resolve();
  private localKex: Uint8Array | null = null;
  private remoteKex: Uint8Array | null = null;
  private kexName: string | null = null;
  private hostKeyAlgorithm: string | null = null;
  private ecdhPair: CryptoKeyPair | null = null;
  private curvePair: Curve25519KeyPair | null = null;
  private hybridPair: MlKem768X25519KeyPair | null = null;
  private clientPublic: Uint8Array | null = null;
  private sessionId: Uint8Array | null = null;
  private keys: SessionKeys | null = null;
  private cipherC2S = 'aes128-gcm@openssh.com';
  private cipherS2C = 'aes128-gcm@openssh.com';
  private macC2S = 'none';
  private macS2C = 'none';
  private encryptor: Cipher | null = null;
  private decryptor: Cipher | null = null;
  private signer: SSHHMAC | null = null;
  private verifier: SSHHMAC | null = null;
  private serverSigAlgs: string[] = [];
  private authRequestSent = false;
  private passwordAuthMethod: 'password' | 'keyboard-interactive' = 'password';
  private keyboardInteractiveRounds = 0;
  private keyboardInteractivePasswordSent = false;
  private ignoreNextKexPacket = false;
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private keepalivePending = 0;
  private nextChannelID = 0;
  private readonly channels = new Map<number, { channel: SSHChannel; handle: SessionHandler }>();
  private readonly streams = new Map<number, SSHChannelStream>();
  private authentication?: { resolve(): void; reject(error: unknown): void };

  constructor(
    private readonly socket: SSHDuplex,
    private readonly config: SSHCredentials,
    private readonly events: SSHClientEvents = {},
  ) {}

  get negotiated() {
    return { kex: this.kexName, cipherC2S: this.cipherC2S, cipherS2C: this.cipherS2C, macC2S: this.macC2S, macS2C: this.macS2C };
  }

  // 读循环在认证后继续服务通道，调用者只等待 USERAUTH_SUCCESS。
  async start(): Promise<void> {
    if (this.phase !== 'version' || this.authentication) throw new Error('SSH client already started or closed');
    return new Promise<void>((resolve, reject) => {
      this.authentication = { resolve, reject };
      void this.readLoop().catch((error) => this.fail(error, 'read_error'));
    });
  }

  close(error: unknown = new Error('SSH connection closed')): void {
    if (this.phase === 'closed') return;
    this.phase = 'closed';
    this.authentication?.reject(error);
    this.authentication = undefined;
    this.clearEphemeralKeys();
    this.config.password = this.config.privateKey = this.config.keyPassphrase = undefined;
    if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
    this.keepaliveTimer = null;
    for (const stream of this.streams.values()) stream.abort(new Error('SSH connection closed'));
    this.streams.clear();
    this.channels.clear();
    this.writer?.releaseLock();
    this.writer = null;
    void Promise.resolve(this.socket.close()).catch(() => undefined);
  }

  private fail(error: unknown, event: string): void {
    if (this.phase === 'closed') return;
    const connected = this.phase === 'authenticated';
    this.close(error);
    if (connected) this.events.disconnected?.(error, event);
  }

  private remoteClosed(): void {
    if (this.phase === 'closed') return;
    const connected = this.phase === 'authenticated';
    this.status('remote_closed', 'The SSH server closed the connection');
    this.close(new Error('The SSH server closed the connection'));
    if (connected) this.events.disconnected?.();
  }

  private status(event: string, message: string): void { this.events.status?.(event, message); }

  private async readLoop(): Promise<void> {
    this.status('version_exchange', 'Exchanging SSH protocol versions');
    await this.write(this.transport.getLocalIdentification());
    const reader = this.socket.readable.getReader();
    try {
      while (this.phase !== 'closed') {
        const { value, done } = await reader.read();
        if (done) {
          this.remoteClosed();
          return;
        }
        if (value.length > 0) await this.consume(value);
      }
    } finally {
      try { reader.releaseLock(); } catch { /* ignored */ }
    }
  }

  private async consume(data: Uint8Array): Promise<void> {
    if (this.phase === 'version') {
      const merged = new Uint8Array(this.versionBuffer.length + data.length);
      merged.set(this.versionBuffer);
      merged.set(data, this.versionBuffer.length);
      if (merged.length > MAX_VERSION_BYTES) throw new Error('SSH identification banner is too large');
      this.versionBuffer = merged;
      let start = 0;
      while (true) {
        const newline = this.versionBuffer.indexOf(0x0a, start);
        if (newline < 0) return;
        const bytes = this.versionBuffer.subarray(start, newline + 1);
        start = newline + 1;
        const line = this.decoder.decode(bytes).replace(/\r?\n$/, '');
        if (!line.startsWith('SSH-')) continue;
        if (!isSSH2Identification(line)) throw new Error('The server does not support SSH 2.0');
        this.transport.setRemoteVersion(line);
        const remaining = this.versionBuffer.subarray(start);
        this.versionBuffer = new Uint8Array();
        this.phase = 'kex';
        this.status('version_ready', 'Version exchange complete; negotiating keys');
        await this.startKex();
        if (remaining.length > 0) {
          this.parser.feed(remaining);
          await this.processPackets();
        }
        return;
      }
    }
    this.parser.feed(data);
    await this.processPackets();
  }

  private async startKex(): Promise<void> {
    this.localKex = KEXInitBuilder.build();
    await this.sendPlain(this.localKex);
  }

  private async processPackets(): Promise<void> {
    while (this.phase !== 'closed') {
      // NEWKEYS may enable inbound encryption while this same TCP chunk still
      // contains encrypted packets, so recompute framing on every iteration.
      const spec = this.decryptor ? getCipherSpec(this.cipherS2C) : null;
      const mac = this.decryptor ? getMacSpec(this.macS2C) : null;
      const packet = await this.parser.nextPacket(
        spec?.blockSize ?? 8,
        this.decryptor ? (data, sequence, aad, commit) => this.decryptor!.decrypt(data, sequence, aad, commit) : (data) => data,
        spec?.aead ? 'gcm' : mac?.etm ? 'etm' : 'standard',
        mac?.length ?? 0,
        this.verifier ? (data, mac, sequence) => this.verifier!.verify(data, sequence, mac) : undefined,
      );
      if (!packet) return;
      await this.handlePacket(packet);
    }
  }

  private async handlePacket(packet: SSHPacket): Promise<void> {
    const type = packet.payload[0];
    if (type === SSH_MSG_DISCONNECT) {
      this.validateDisconnect(packet.payload);
      this.remoteClosed();
      return;
    }
    if (type === SSH_MSG_IGNORE) {
      const data = this.readBytes(packet.payload, 1);
      if (data.next !== packet.payload.length) throw new Error('Malformed SSH ignore message');
      return;
    }
    if (type === SSH_MSG_DEBUG) {
      this.validateDebug(packet.payload);
      return;
    }
    if (type === SSH_MSG_UNIMPLEMENTED) {
      if (packet.payload.length !== 5) throw new Error('Malformed SSH unimplemented message');
      return;
    }
    if (type === SSH_MSG_GLOBAL_REQUEST) {
      await this.handleGlobalRequest(packet.payload);
      return;
    }
    if (type === SSH_MSG_REQUEST_SUCCESS || type === SSH_MSG_REQUEST_FAILURE) {
      this.keepalivePending = 0;
      return;
    }
    if (type === SSH_MSG_KEXINIT && this.phase !== 'kex') throw new Error('Server-initiated SSH rekey is not supported');
    if (this.phase === 'kex') await this.handleKex(type, packet.payload);
    else if (this.phase === 'auth') await this.handleAuth(type, packet.payload);
    else if (this.phase === 'authenticated') await this.handleChannel(type, packet.payload);
  }

  private async handleKex(type: number, payload: Uint8Array): Promise<void> {
    if (this.ignoreNextKexPacket) {
      this.ignoreNextKexPacket = false;
      return;
    }
    if (type === SSH_MSG_KEXINIT) {
      if (this.encryptor) throw new Error('SSH rekey is not supported by this terminal session');
      if (this.remoteKex) throw new SSHKeyExchangeError('Duplicate SSH KEXINIT');
      this.remoteKex = payload;
      const client = parseKEXInit(this.localKex!);
      const server = parseKEXInit(payload);
      this.kexName = negotiate(filterExtInfo(client.kexAlgorithms), filterExtInfo(server.kexAlgorithms), 'key exchange algorithm');
      this.hostKeyAlgorithm = negotiate(client.hostKeyAlgorithms, server.hostKeyAlgorithms, 'host key algorithm');
      this.ignoreNextKexPacket = server.firstKexPacketFollows
        && (filterExtInfo(server.kexAlgorithms)[0] !== this.kexName || server.hostKeyAlgorithms[0] !== this.hostKeyAlgorithm);
      this.cipherC2S = negotiate(client.encryptionC2S, server.encryptionC2S, 'client cipher');
      this.cipherS2C = negotiate(client.encryptionS2C, server.encryptionS2C, 'server cipher');
      // OpenSSH AEAD ciphers authenticate packets internally, independently per direction.
      this.macC2S = getCipherSpec(this.cipherC2S).aead
        ? 'none' : negotiate(client.macC2S, server.macC2S, 'client MAC');
      this.macS2C = getCipherSpec(this.cipherS2C).aead
        ? 'none' : negotiate(client.macS2C, server.macS2C, 'server MAC');
      if (negotiate(client.compressionC2S, server.compressionC2S, 'client compression') !== 'none'
        || negotiate(client.compressionS2C, server.compressionS2C, 'server compression') !== 'none') {
        throw new Error('SSH compression is not supported');
      }
      this.status('kex_negotiated', this.kexName);
    }
    if (type === SSH_MSG_KEXINIT || type === SSH_MSG_KEX_ECDH_REPLY) {
      try {
        if (type === SSH_MSG_KEXINIT) await this.sendEcdhInit();
        else await this.handleEcdhReply(payload);
      } catch (error) {
        if (this.kexName === KEX_ALGORITHM_MLKEM768X25519_SHA256) {
          // RFC 4253 / RFC 10042: SSH_DISCONNECT_KEY_EXCHANGE_FAILED (3).
          const disconnect = concat(new Uint8Array([SSH_MSG_DISCONNECT]), encodeUint32(3),
            encodeString('SSH key exchange failed'), encodeString(''));
          try {
            if (this.encryptor) await this.sendEncrypted(disconnect);
            else await this.sendPlain(disconnect);
          } catch { /* The transport may already be closed. */ }
          // A failed negotiated hybrid exchange is terminal; never reconnect
          // repeatedly or silently renegotiate a weaker algorithm.
          if (!(error instanceof SSHAuthDefectError)) {
            throw new SSHKeyExchangeError(error instanceof Error ? error.message : 'SSH key exchange failed');
          }
        }
        throw error;
      } finally {
        if (type === SSH_MSG_KEX_ECDH_REPLY) this.clearEphemeralKeys();
      }
      return;
    }
    if (type === SSH_MSG_NEWKEYS) {
      if (!this.keys || !this.encryptor) throw new Error('Received NEWKEYS before completing key exchange');
      // The server's new keys apply only to subsequent inbound packets.
      await this.enableInboundEncryption();
      this.phase = 'auth';
      this.status('authenticating', 'Encrypted transport established; authenticating');
      await this.sendEncrypted(new Uint8Array([SSH_MSG_SERVICE_REQUEST, ...encodeString('ssh-userauth')]));
    }
  }

  private async sendEcdhInit(): Promise<void> {
    if (this.kexName === KEX_ALGORITHM_MLKEM768X25519_SHA256) {
      this.hybridPair = await MlKem768X25519KeyExchange.generateKeyPair();
      this.clientPublic = this.hybridPair.publicKey;
      await this.sendPlain(MlKem768X25519KeyExchange.buildInit(this.clientPublic));
      return;
    }
    if (this.kexName && isCurve25519KEXAlgorithm(this.kexName)) {
      this.curvePair = await Curve25519KeyExchange.generateKeyPair();
      this.clientPublic = await Curve25519KeyExchange.exportRawPublicKey(this.curvePair);
      await this.sendPlain(Curve25519KeyExchange.buildInit(this.clientPublic));
      return;
    }
    if (this.kexName === KEX_ALGORITHM_ECDH_NISTP256) {
      this.ecdhPair = await ECDHKeyExchange.generateKeyPair();
      this.clientPublic = await ECDHKeyExchange.exportRawPublicKey(this.ecdhPair);
      await this.sendPlain(ECDHKeyExchange.buildInit(this.clientPublic));
      return;
    }
    throw new Error(`Unsupported key exchange algorithm: ${this.kexName ?? 'none'}`);
  }

  private async handleEcdhReply(payload: Uint8Array): Promise<void> {
    if (!this.kexName || !this.clientPublic || !this.localKex || !this.remoteKex) throw new Error('Unexpected key exchange reply');
    const { hostKey, serverRawPublicKey, signature } = this.kexName === KEX_ALGORITHM_MLKEM768X25519_SHA256
      ? MlKem768X25519KeyExchange.parseReply(payload)
      : ECDHKeyExchange.parseReply(payload);
    let sharedSecret: Uint8Array;
    let hash: Uint8Array;
    if (this.kexName === KEX_ALGORITHM_MLKEM768X25519_SHA256) {
      const pair = this.hybridPair;
      this.hybridPair = null;
      if (!pair) throw new Error('Missing hybrid key exchange key');
      sharedSecret = await MlKem768X25519KeyExchange.computeSharedSecret(pair, serverRawPublicKey);
      // Same SHA-256 transcript as X25519, but with the hybrid SSH string K.
      hash = await Curve25519KeyExchange.computeExchangeHash(this.transport.getLocalVersion(), this.transport.getRemoteVersion(), this.localKex, this.remoteKex, hostKey, this.clientPublic, serverRawPublicKey, sharedSecret);
    } else if (isCurve25519KEXAlgorithm(this.kexName)) {
      if (!this.curvePair) throw new Error('Missing Curve25519 key');
      sharedSecret = await Curve25519KeyExchange.computeSharedSecret(this.curvePair.privateKey, serverRawPublicKey);
      hash = await Curve25519KeyExchange.computeExchangeHash(this.transport.getLocalVersion(), this.transport.getRemoteVersion(), this.localKex, this.remoteKex, hostKey, this.clientPublic, serverRawPublicKey, sharedSecret);
    } else {
      if (!this.ecdhPair) throw new Error('Missing ECDH key');
      sharedSecret = await ECDHKeyExchange.computeSharedSecret(this.ecdhPair.privateKey, serverRawPublicKey);
      hash = await ECDHKeyExchange.computeExchangeHash(this.transport.getLocalVersion(), this.transport.getRemoteVersion(), this.localKex, this.remoteKex, hostKey, this.clientPublic, serverRawPublicKey, sharedSecret);
    }
    const keyTypeLength = readUint32(hostKey, 0);
    if (keyTypeLength > 128 || keyTypeLength + 4 > hostKey.length) throw new Error('Malformed SSH host key');
    const keyType = this.decoder.decode(hostKey.subarray(4, 4 + keyTypeLength));
    if (!this.isHostKeyAlgorithmCompatible(this.hostKeyAlgorithm, keyType)) throw new Error(`Server used ${keyType}, but negotiated ${this.hostKeyAlgorithm ?? 'no host key algorithm'}`);
    const fingerprint = `SHA256:${this.base64(new Uint8Array(await crypto.subtle.digest('SHA-256', toBufferSource(hostKey))))}`;
    if (!await this.verifyHostSignature(hostKey, signature, hash)) throw new SSHAuthDefectError('SSH host key signature verification failed');
    const trust = classifyHostKey(this.config.expectedFingerprint, fingerprint);
    const trusted = trust === 'trusted';
    if (!trusted) this.status('host_key_confirmation', 'Confirm this host key before credentials are sent');
    const accepted = await this.events.hostKey?.(fingerprint, keyType, trusted);
    if (!trusted && !accepted) throw new SSHAuthDefectError('Host key was not accepted');
    if (this.phase === 'closed') return;
    this.status('host_key_verified', `Host key verified (${keyType})`);

    this.sessionId ??= hash;
    const c2s = getCipherSpec(this.cipherC2S);
    const s2c = getCipherSpec(this.cipherS2C);
    this.keys = await KeyDerivation.deriveKeys(
      sharedSecret,
      hash,
      this.sessionId,
      c2s.ivLength,
      s2c.ivLength,
      getMacSpec(this.macC2S).keyLength,
      getMacSpec(this.macS2C).keyLength,
      c2s.keyLength,
      s2c.keyLength,
    );
    // Each direction switches independently at its NEWKEYS boundary. Sending
    // ours now also works with servers that wait before sending their NEWKEYS.
    await this.sendPlain(new Uint8Array([SSH_MSG_NEWKEYS]));
    await this.enableOutboundEncryption();
  }

  private clearEphemeralKeys(): void {
    this.hybridPair = null;
    this.curvePair = null;
    this.ecdhPair = null;
    this.clientPublic = null;
  }

  private async verifyHostSignature(hostKey: Uint8Array, signature: Uint8Array, hash: Uint8Array): Promise<boolean> {
    let offset = 0;
    const keyType = this.readString(hostKey, offset); offset = keyType.next;
    let sigOffset = 0;
    const signatureType = this.readString(signature, sigOffset); sigOffset = signatureType.next;
    const signatureField = this.readBytes(signature, sigOffset);
    if (signatureField.next !== signature.length) throw new Error('Malformed SSH host signature');
    const rawSignature = signatureField.value;
    if (keyType.value === COMPOSITE_HOST_KEY) {
      if (this.hostKeyAlgorithm !== COMPOSITE_HOST_KEY || signatureType.value !== COMPOSITE_HOST_KEY) {
        throw new Error('Composite host key or signature does not match the negotiated algorithm');
      }
      return verifyCompositeHostSignature(hostKey, offset, rawSignature, hash);
    }
    if (keyType.value === 'ssh-ed25519') {
      if (this.hostKeyAlgorithm !== 'ssh-ed25519' || signatureType.value !== 'ssh-ed25519') throw new Error('Ed25519 host key or signature does not match the negotiated algorithm');
      const keyField = this.readBytes(hostKey, offset);
      if (keyField.next !== hostKey.length || keyField.value.length !== 32 || rawSignature.length !== 64) throw new Error('Malformed Ed25519 host key or signature');
      const rawKey = keyField.value;
      const key = await crypto.subtle.importKey('raw', toBufferSource(rawKey), { name: 'Ed25519' }, false, ['verify']);
      return crypto.subtle.verify('Ed25519', key, toBufferSource(rawSignature), toBufferSource(hash));
    }
    if (keyType.value.startsWith('ecdsa-sha2-nistp')) {
      if (this.hostKeyAlgorithm !== keyType.value || signatureType.value !== keyType.value) throw new Error('ECDSA host key or signature does not match the negotiated algorithm');
      const curveName = this.readString(hostKey, offset); offset = curveName.next;
      const keyField = this.readBytes(hostKey, offset);
      if (keyField.next !== hostKey.length) throw new Error('Malformed ECDSA host key');
      const rawKey = keyField.value;
      const curve = keyType.value.endsWith('256') ? 'P-256' : keyType.value.endsWith('384') ? 'P-384' : 'P-521';
      if (curveName.value !== keyType.value.replace('ecdsa-sha2-', '')) throw new Error('ECDSA curve name does not match the host key type');
      const digest = curve === 'P-256' ? 'SHA-256' : curve === 'P-384' ? 'SHA-384' : 'SHA-512';
      const coordinateBytes = curve === 'P-256' ? 32 : curve === 'P-384' ? 48 : 66;
      const key = await crypto.subtle.importKey('raw', toBufferSource(rawKey), { name: 'ECDSA', namedCurve: curve }, false, ['verify']);
      return crypto.subtle.verify({ name: 'ECDSA', hash: digest }, key, toBufferSource(this.sshEcdsaToRaw(rawSignature, coordinateBytes)), toBufferSource(hash));
    }
    if (keyType.value === 'ssh-rsa') {
      if (signatureType.value !== 'rsa-sha2-256' && signatureType.value !== 'rsa-sha2-512') throw new Error(`Unsupported RSA host signature type: ${signatureType.value}`);
      if (signatureType.value !== this.hostKeyAlgorithm) throw new Error(`RSA signature ${signatureType.value} does not match negotiated ${this.hostKeyAlgorithm}`);
      const exponent = this.readBytes(hostKey, offset); offset = exponent.next;
      const modulusField = this.readBytes(hostKey, offset);
      if (modulusField.next !== hostKey.length || exponent.value.length === 0 || modulusField.value.length === 0) throw new Error('Malformed RSA host key');
      const modulus = modulusField.value;
      const digest = signatureType.value === 'rsa-sha2-512' ? 'SHA-512' : 'SHA-256';
      const key = await crypto.subtle.importKey('jwk', { kty: 'RSA', e: this.base64UrlUnsigned(exponent.value), n: this.base64UrlUnsigned(modulus), ext: true }, { name: 'RSASSA-PKCS1-v1_5', hash: digest }, false, ['verify']);
      return crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, toBufferSource(rawSignature), toBufferSource(hash));
    }
    throw new Error(`Unsupported host key type: ${keyType.value}`);
  }

  private async enableOutboundEncryption(): Promise<void> {
    if (!this.keys) throw new Error('Session keys are not available');
    const c2s = getCipherSpec(this.cipherC2S);
    this.encryptor = c2s.mode === 'gcm'
      ? new SSHAESGCMCipher(this.keys.encKeyClientToServer.subarray(0, c2s.keyLength), this.keys.ivClientToServer)
      : new SSHAESCTRCipher(this.keys.encKeyClientToServer.subarray(0, c2s.keyLength), this.keys.ivClientToServer);
    await this.encryptor.init();
    if (!c2s.aead) { this.signer = new SSHHMAC(this.macC2S, this.keys.integrityKeyC2S); await this.signer.init(); }
  }

  private async enableInboundEncryption(): Promise<void> {
    if (!this.keys) throw new Error('Session keys are not available');
    const s2c = getCipherSpec(this.cipherS2C);
    this.decryptor = s2c.mode === 'gcm'
      ? new SSHAESGCMCipher(this.keys.encKeyServerToClient.subarray(0, s2c.keyLength), this.keys.ivServerToClient)
      : new SSHAESCTRCipher(this.keys.encKeyServerToClient.subarray(0, s2c.keyLength), this.keys.ivServerToClient);
    await this.decryptor.init();
    if (!s2c.aead) { this.verifier = new SSHHMAC(this.macS2C, this.keys.integrityKeyS2C); await this.verifier.init(); }
  }

  private async handleAuth(type: number, payload: Uint8Array): Promise<void> {
    if (type === SSH_MSG_EXT_INFO) {
      if (this.authRequestSent) throw new Error('Unexpected SSH extension information after authentication started');
      this.serverSigAlgs = parseServerSigAlgs(payload);
      return;
    }
    if (type === SSH_MSG_SERVICE_ACCEPT) {
      const service = this.readString(payload, 1);
      if (service.next !== payload.length || service.value !== 'ssh-userauth') throw new Error('Invalid SSH user authentication service acceptance');
      if (this.authRequestSent) throw new Error('Duplicate SSH user authentication service acceptance');
      const request = this.config.authMethod === 'publickey'
        ? await SSHAuth.buildPublicKeyAuthRequest(this.config.username, this.config.privateKey!, this.sessionId!, this.serverSigAlgs, this.config.keyPassphrase)
        : SSHAuth.buildPasswordAuthRequest(this.config.username, this.config.password!);
      this.authRequestSent = true;
      // 私钥与口令一经使用即从内存清除，避免后续交互期间泄漏。
      if (this.config.authMethod === 'publickey') { this.config.privateKey = undefined; this.config.keyPassphrase = undefined; }
      await this.sendEncrypted(request);
      return;
    }
    if (type === SSH_MSG_USERAUTH_INFO_REQUEST) {
      if (this.config.authMethod !== 'password' || this.passwordAuthMethod !== 'keyboard-interactive' || !this.authRequestSent) {
        throw new Error('Unexpected SSH keyboard-interactive challenge');
      }
      this.keyboardInteractiveRounds++;
      if (this.keyboardInteractiveRounds > 16) throw new Error('Too many SSH keyboard-interactive challenge rounds');
      const challenge = SSHAuth.parseKeyboardInteractiveChallenge(payload);
      let responses: string[];
      if (challenge.prompts.length === 0) {
        responses = [];
      } else {
        if (this.keyboardInteractivePasswordSent || this.config.password === undefined) {
          throw new Error('SSH keyboard-interactive requested credentials more than once');
        }
        responses = SSHAuth.passwordResponsesForChallenge(challenge, this.config.password, {
          username: this.config.username,
          host: this.config.host,
        });
      }
      const response = SSHAuth.buildKeyboardInteractiveResponse(responses);
      if (responses.length > 0) {
        this.keyboardInteractivePasswordSent = true;
        this.config.password = undefined;
      }
      await this.sendEncrypted(response);
      return;
    }
    if (type === SSH_MSG_USERAUTH_SUCCESS) {
      if (payload.length !== 1) throw new Error('Malformed SSH authentication success');
      if (!this.authRequestSent) throw new Error('SSH authentication completed before credentials were sent');
      this.config.password = undefined;
      this.config.privateKey = undefined;
      this.config.keyPassphrase = undefined;
      this.phase = 'authenticated';
      this.startKeepalive();
      this.authentication!.resolve();
      this.authentication = undefined;
      return;
    }
    if (type === SSH_MSG_USERAUTH_FAILURE) {
      if (!this.authRequestSent) throw new Error('SSH authentication failed before credentials were sent');
      const methods = this.validateAuthFailure(payload);
      if (this.config.authMethod === 'password'
        && this.passwordAuthMethod === 'password'
        && this.config.password !== undefined
        && methods.includes('keyboard-interactive')) {
        this.passwordAuthMethod = 'keyboard-interactive';
        await this.sendEncrypted(SSHAuth.buildKeyboardInteractiveAuthRequest(this.config.username));
        return;
      }
      this.config.password = undefined;
      throw new SSHAuthDefectError('SSH authentication failed');
    }
  }

  // 先注册再发送 OPEN，避免快速回复先于工作台登记用途到达。
  createSessionChannel(handle: SessionHandler) {
    if (this.phase !== 'authenticated') throw new Error('SSH connection is not authenticated');
    const channelID = this.nextChannelID++;
    const channel = new SSHChannel();
    const payload = channel.buildOpenSession(channelID);
    this.channels.set(channelID, { channel, handle });
    const open = async () => {
      try { await this.sendEncrypted(payload); }
      catch (error) { this.channels.delete(channelID); throw error; }
    };
    return { channelID, channel, open };
  }

  async openDirectTCPIP(host: string, port: number, idleTimeoutMs?: number): Promise<SSHChannelStream> {
    if (this.phase !== 'authenticated') throw new Error('SSH connection is not authenticated');
    if (this.streams.size >= 24) throw new Error('Too many forwarding requests');
    const id = this.nextChannelID++;
    const stream = new SSHChannelStream({
      send: (payload) => this.sendEncrypted(payload),
      data: (channel, chunk) => this.sendChannelData(channel, chunk),
      remove: () => { this.streams.delete(id); },
    }, idleTimeoutMs);
    this.streams.set(id, stream);
    try {
      await this.sendEncrypted(stream.channel.buildOpenDirectTCPIP(id, host, port));
      await stream.opened;
      return stream;
    } catch (error) {
      stream.abort(new Error('Unable to open forwarding channel'));
      throw error;
    }
  }

  private async handleChannel(type: number, payload: Uint8Array): Promise<void> {
    if (payload.length < 5) throw new Error('Malformed SSH channel message');
    const id = readUint32(payload, 1);
    const stream = this.streams.get(id);
    if (stream) return stream.handle(type, payload);
    const entry = this.channels.get(id);
    if (!entry) throw new Error('SSH channel message has an unknown recipient');
    const { channel, handle } = entry;
    switch (type) {
      case SSH_MSG_CHANNEL_OPEN_CONFIRMATION:
        channel.handleOpenConfirmation(payload);
        return handle(channel, { type: 'open' });
      case SSH_MSG_CHANNEL_OPEN_FAILURE:
        channel.handleOpenFailure(payload);
        this.channels.delete(id);
        return handle(channel, { type: 'rejected' });
      case SSH_MSG_CHANNEL_SUCCESS:
      case SSH_MSG_CHANNEL_FAILURE:
        channel.handleRequestResult(payload);
        return handle(channel, { type: type === SSH_MSG_CHANNEL_SUCCESS ? 'success' : 'failure' });
      case SSH_MSG_CHANNEL_DATA:
      case SSH_MSG_CHANNEL_EXTENDED_DATA: {
        const stderr = type === SSH_MSG_CHANNEL_EXTENDED_DATA;
        const output = stderr ? channel.handleExtendedData(payload) : channel.handleChannelData(payload);
        await handle(channel, { type: stderr ? 'stderr' : 'data', output });
        const amount = channel.takeLocalWindowAdjustment(LOCAL_WINDOW_THRESHOLD);
        if (amount && !channel.hasSentClose()) await this.sendEncrypted(channel.buildWindowAdjust(amount));
        return;
      }
      case SSH_MSG_CHANNEL_WINDOW_ADJUST:
        channel.handleWindowAdjust(payload);
        return handle(channel, { type: 'window' });
      case SSH_MSG_CHANNEL_EOF:
        channel.handleEof(payload);
        return handle(channel, { type: 'eof' });
      case SSH_MSG_CHANNEL_CLOSE:
        channel.handleClose(payload);
        this.channels.delete(id);
        if (!channel.hasSentClose()) await this.sendEncrypted(channel.buildClose());
        return handle(channel, { type: 'close' });
      case SSH_MSG_CHANNEL_REQUEST: {
        const request = this.readString(payload, 5);
        const offset = request.next;
        if (offset >= payload.length || payload[offset] > 1) throw new Error('Malformed channel request');
        if (request.value === 'exit-status') {
          if (payload.length !== offset + 5) throw new Error('Malformed exit status');
          await handle(channel, { type: 'exit-status', code: readUint32(payload, offset + 1) });
        } else if (request.value === 'exit-signal') {
          await handle(channel, { type: 'exit-signal', signal: this.readString(payload, offset + 1).value });
        }
        if (payload[offset]) {
          const reply = new Uint8Array(5);
          reply[0] = SSH_MSG_CHANNEL_FAILURE;
          new DataView(reply.buffer).setUint32(1, channel.getRemoteChannelID());
          await this.sendEncrypted(reply);
        }
        return;
      }
    }
  }

  private async handleGlobalRequest(payload: Uint8Array): Promise<void> {
    if (payload.length < 6) throw new Error('Malformed global request');
    const nameLength = readUint32(payload, 1);
    if (5 + nameLength >= payload.length) throw new Error('Malformed global request');
    try { new TextDecoder('utf-8', { fatal: true }).decode(payload.subarray(5, 5 + nameLength)); }
    catch { throw new Error('Malformed global request name'); }
    if (payload[5 + nameLength] > 1) throw new Error('Malformed global request reply flag');
    const wantsReply = payload[5 + nameLength] === 1;
    if (wantsReply && this.encryptor) await this.sendEncrypted(new Uint8Array([SSH_MSG_REQUEST_FAILURE]));
  }

  private startKeepalive(): void {
    this.keepaliveTimer = setInterval(() => {
      if (this.phase === 'closed') return;
      if (this.keepalivePending >= 3) {
        this.fail(new Error('SSH keepalive timed out'), 'keepalive_timeout');
        return;
      }
      this.keepalivePending++;
      const payload = new Uint8Array(1 + 4 + KEEPALIVE_NAME.length + 1);
      payload[0] = SSH_MSG_GLOBAL_REQUEST;
      new DataView(payload.buffer).setUint32(1, KEEPALIVE_NAME.length, false);
      payload.set(KEEPALIVE_NAME, 5);
      payload[payload.length - 1] = 1;
      void this.sendEncrypted(payload).catch((error) => this.fail(error, 'keepalive_failed'));
    }, 25_000);
  }

  private async sendPlain(payload: Uint8Array): Promise<void> {
    await this.serialSend(async () => {
      const packet = await SSHPacketBuilder.build(payload, 8, null, this.sendSequence);
      this.sendSequence = nextSequenceNumber(this.sendSequence);
      await this.write(packet);
    });
  }

  private outboundPacketMode(): 'gcm' | 'etm' | 'standard' {
    if (getCipherSpec(this.cipherC2S).aead) return 'gcm';
    return getMacSpec(this.macC2S).etm ? 'etm' : 'standard';
  }

  async sendEncrypted(payload: Uint8Array): Promise<void> {
    await this.serialSend(async () => {
      if (!this.encryptor) throw new Error('SSH encryption is not initialized');
      const spec = getCipherSpec(this.cipherC2S);
      const packet = await SSHPacketBuilder.build(payload, spec.blockSize, (data, sequence, aad) => this.encryptor!.encrypt(data, sequence, aad), this.sendSequence,
        this.outboundPacketMode(),
        this.signer ? (data, sequence) => this.signer!.sign(data, sequence) : undefined);
      this.sendSequence = nextSequenceNumber(this.sendSequence);
      await this.write(packet);
    });
  }

  async sendChannelData(channel: SSHChannel, chunk: ChannelDataChunk): Promise<void> {
    await this.serialSend(async () => {
      if (!this.encryptor) throw new Error('SSH encryption is not initialized');
      const spec = getCipherSpec(this.cipherC2S);
      const packet = await SSHPacketBuilder.buildWithPayloadWriter(chunk.payloadLength, (target, offset) => channel.writeChannelDataPayload(target, offset, chunk.source, chunk.sourceOffset, chunk.bytesConsumed), spec.blockSize, (data, sequence, aad) => this.encryptor!.encrypt(data, sequence, aad), this.sendSequence,
        this.outboundPacketMode(),
        this.signer ? (data, sequence) => this.signer!.sign(data, sequence) : undefined);
      this.sendSequence = nextSequenceNumber(this.sendSequence);
      await this.write(packet);
    });
  }

  private async serialSend(operation: () => Promise<void>): Promise<void> {
    const next = this.sendChain.then(operation);
    this.sendChain = next.catch(() => undefined);
    await next;
  }

  private async write(data: Uint8Array): Promise<void> {
    if (this.phase === 'closed') throw new Error('SSH connection closed');
    const writer = this.writer ?? this.socket.writable.getWriter();
    this.writer = writer;
    await writer.write(data);
  }

  private readBytes(bytes: Uint8Array, offset: number): { value: Uint8Array; next: number } {
    if (offset + 4 > bytes.length) throw new Error('Malformed SSH key data');
    const length = readUint32(bytes, offset);
    if (length > bytes.length - offset - 4) throw new Error('Malformed SSH key data');
    return { value: bytes.subarray(offset + 4, offset + 4 + length), next: offset + 4 + length };
  }

  private readString(bytes: Uint8Array, offset: number): { value: string; next: number } {
    const field = this.readBytes(bytes, offset);
    try {
      return { value: new TextDecoder('utf-8', { fatal: true }).decode(field.value), next: field.next };
    } catch {
      throw new Error('Malformed SSH text field');
    }
  }

  private sshEcdsaToRaw(signature: Uint8Array, coordinateBytes: number): Uint8Array {
    const rField = this.readBytes(signature, 0);
    const sField = this.readBytes(signature, rField.next);
    if (sField.next !== signature.length) throw new Error('Malformed ECDSA signature trailing data');
    const trim = (value: Uint8Array): Uint8Array => {
      if (value.length === 0 || (value[0] & 0x80) !== 0) throw new Error('ECDSA signature integers must be positive');
      if (value.length > 1 && value[0] === 0 && (value[1] & 0x80) === 0) throw new Error('ECDSA signature integer is not minimally encoded');
      const normalized = value.length > 1 && value[0] === 0 ? value.subarray(1) : value;
      if (normalized.every((byte) => byte === 0)) throw new Error('ECDSA signature integers must be non-zero');
      return normalized;
    };
    const r = trim(rField.value); const s = trim(sField.value);
    if (r.length > coordinateBytes || s.length > coordinateBytes) throw new Error('Invalid ECDSA signature');
    const result = new Uint8Array(coordinateBytes * 2);
    result.set(r, coordinateBytes - r.length);
    result.set(s, coordinateBytes * 2 - s.length);
    return result;
  }

  private base64(bytes: Uint8Array): string {
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary).replace(/=+$/, '');
  }

  private base64UrlUnsigned(bytes: Uint8Array): string {
    let start = 0;
    while (start < bytes.length - 1 && bytes[start] === 0) start++;
    return this.base64(bytes.subarray(start)).replace(/\+/g, '-').replace(/\//g, '_');
  }

  private validateDisconnect(payload: Uint8Array): void {
    if (payload.length < 13) throw new Error('Malformed SSH disconnect message');
    let offset = 5;
    offset = this.readBytes(payload, offset).next;
    offset = this.readBytes(payload, offset).next;
    if (offset !== payload.length) throw new Error('Malformed SSH disconnect message');
  }

  private validateDebug(payload: Uint8Array): void {
    if (payload.length < 10 || payload[1] > 1) throw new Error('Malformed SSH debug message');
    let offset = 2;
    offset = this.readBytes(payload, offset).next;
    offset = this.readBytes(payload, offset).next;
    if (offset !== payload.length) throw new Error('Malformed SSH debug message');
  }

  private validateAuthFailure(payload: Uint8Array): string[] {
    if (payload.length < 6) throw new Error('Malformed SSH authentication failure');
    const methodsLength = readUint32(payload, 1);
    if (methodsLength > payload.length - 6 || methodsLength + 6 !== payload.length) {
      throw new Error('Malformed SSH authentication failure');
    }
    const partialSuccess = payload[payload.length - 1];
    if (partialSuccess > 1) throw new Error('Malformed SSH authentication partial-success flag');
    if (partialSuccess === 1) throw new Error('Multi-factor SSH authentication is not supported');
    let methods: string;
    try { methods = new TextDecoder('utf-8', { fatal: true }).decode(payload.subarray(5, 5 + methodsLength)); }
    catch { throw new Error('Malformed SSH authentication methods'); }
    if (methods && methods.split(',').some((method) => method.length === 0 || !/^[A-Za-z0-9@._+-]+$/.test(method))) {
      throw new Error('Malformed SSH authentication methods');
    }
    return methods ? methods.split(',') : [];
  }

  private isHostKeyAlgorithmCompatible(negotiated: string | null, keyType: string): boolean {
    if (!negotiated) return false;
    if (negotiated === keyType) return true;
    return keyType === 'ssh-rsa' && (negotiated === 'rsa-sha2-256' || negotiated === 'rsa-sha2-512');
  }

}
