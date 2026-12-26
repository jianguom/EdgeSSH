/** TCP 套接字和跳板通道都提供有序字节流，协议层无需知道连接来自哪里。 */
export interface SSHDuplex {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;
  close(): void | Promise<void>;
}
