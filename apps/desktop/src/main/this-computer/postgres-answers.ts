import { connect } from "node:net";

const DATABASE_ANSWER_TIMEOUT_MS = 1_000;
/** Postgres's SSLRequest: a length of 8 and the code 80877103, answered with one byte, S or N. */
const SSL_REQUEST = Buffer.from([0, 0, 0, 8, 4, 210, 22, 47]);

/** Resolves once Postgres itself answers on the loopback port; a forwarder that only accepts is not enough. */
export function postgresAnswers(port: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port, signal });
    const fail = (error: Error) => {
      socket.destroy();
      reject(error);
    };
    socket.setTimeout(DATABASE_ANSWER_TIMEOUT_MS, () => fail(new Error("Postgres did not answer")));
    socket.once("connect", () => socket.write(SSL_REQUEST));
    socket.once("data", (reply) => {
      socket.destroy();
      if (reply[0] === 0x4e || reply[0] === 0x53) resolve();
      else reject(new Error("Postgres sent an unexpected reply"));
    });
    socket.once("error", fail);
    socket.once("close", () => reject(new Error("Postgres closed the connection")));
  });
}
