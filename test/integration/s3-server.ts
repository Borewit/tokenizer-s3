import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const READY_TIMEOUT_MS = 30_000;
const READY_INTERVAL_MS = 200;

export interface S3Credentials {
  accessKeyId: string;
  secretAccessKey: string;
}

interface S3ServerImage {
  /** Pinned image, so the integration job does not change behaviour without a reviewable diff. */
  image: string;
  port: number;
  /** Arguments passed to the container. */
  command: string[];
  /** Environment variables configuring the credentials the server accepts. */
  env(credentials: S3Credentials): Record<string, string>;
}

/**
 * S3 servers which validate the signature of requests
 */
const s3Servers: Record<string, S3ServerImage> = {
  versitygw: {
    image: 'versity/versitygw:v1.12.0',
    port: 7070,
    command: ['posix', '/data'],
    env: ({ accessKeyId, secretAccessKey }) => ({
      ROOT_ACCESS_KEY: accessKeyId,
      ROOT_SECRET_KEY: secretAccessKey
    })
  },
  rustfs: {
    image: 'rustfs/rustfs:1.0.7',
    port: 9000,
    command: ['/data'],
    env: ({ accessKeyId, secretAccessKey }) => ({
      RUSTFS_ACCESS_KEY: accessKeyId,
      RUSTFS_SECRET_KEY: secretAccessKey
    })
  }
};

export interface S3TestEnvironment {
  /** Base URL the AWS SDK client should use. */
  endpoint: string;
  credentials: S3Credentials;
  stop(): Promise<void>;
}

/**
 * Names of the servers to test: a running server when `S3_ENDPOINT` is set, the one selected with `S3_SERVER`,
 * or all servers.
 */
export function getServerNames(): string[] {
  const { S3_ENDPOINT, S3_SERVER } = process.env;
  if (S3_ENDPOINT) {
    return [S3_ENDPOINT];
  }
  if (!S3_SERVER) {
    return Object.keys(s3Servers);
  }
  if (!Object.keys(s3Servers).includes(S3_SERVER)) {
    throw new Error(`Unknown S3_SERVER "${S3_SERVER}", expected one of: ${Object.keys(s3Servers).join(', ')}`);
  }
  return [S3_SERVER];
}

/**
 * Check if the tests can run, so they can be skipped instead of failing a developer machine without Docker.
 * On CI a missing Docker is an error, as the job would otherwise pass without testing anything.
 */
export async function isS3ServerAvailable(): Promise<boolean> {
  const { S3_ENDPOINT, CI } = process.env;
  if (S3_ENDPOINT || (await isDockerAvailable())) {
    return true;
  }
  if (CI) {
    throw new Error('Docker is required to run the S3-compatible tests');
  }
  return false;
}

/**
 * Start a Docker-hosted S3 server, or reuse the running server at `S3_ENDPOINT`.
 */
export async function startS3Server(name: string): Promise<S3TestEnvironment> {
  const { S3_ENDPOINT, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY } = process.env;
  if (S3_ENDPOINT) {
    return {
      endpoint: S3_ENDPOINT,
      credentials: { accessKeyId: S3_ACCESS_KEY_ID ?? 'test', secretAccessKey: S3_SECRET_ACCESS_KEY ?? 'test' },
      stop: async () => undefined
    };
  }

  const server = s3Servers[name];
  const credentials = { accessKeyId: 'tokenizer-s3', secretAccessKey: randomBytes(16).toString('hex') };
  const containerName = `tokenizer-s3-${process.pid}-${randomBytes(4).toString('hex')}`;
  const stop = async () => {
    await execFileAsync('docker', ['rm', '-f', '-v', containerName]).catch(() => {
      // The container may already be gone (for example after a failed start).
    });
  };

  try {
    await execFileAsync('docker', [
      'run',
      '-d',
      '--name',
      containerName,
      '-p',
      `127.0.0.1::${server.port}`,
      '--tmpfs',
      '/data:mode=1777',
      ...Object.entries(server.env(credentials)).flatMap(([key, value]) => ['-e', `${key}=${value}`]),
      server.image,
      ...server.command
    ]);
    const endpoint = `http://127.0.0.1:${await getPublishedPort(containerName, server.port)}`;
    await waitForEndpoint(endpoint, containerName);
    return { endpoint, credentials, stop };
  } catch (error) {
    const logs = await getLogs(containerName);
    await stop();
    throw new Error(`${server.image} did not start: ${(error as Error).message}. Container logs:\n${logs}`);
  }
}

async function isDockerAvailable(): Promise<boolean> {
  try {
    await execFileAsync('docker', ['info', '--format', '{{.ServerVersion}}'], { timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

async function getPublishedPort(containerName: string, port: number): Promise<string> {
  const { stdout } = await execFileAsync('docker', ['port', containerName, `${port}/tcp`]);
  const match = /:(\d+)\s*$/.exec(stdout.trim());
  if (!match) {
    throw new Error(`Unable to determine published port from "${stdout.trim()}"`);
  }
  return match[1];
}

async function waitForEndpoint(endpoint: string, containerName: string): Promise<void> {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(endpoint);
      await response.body?.cancel();
      // An unsigned request is refused, but a server still starting answers with a server error
      if (response.status < 500) {
        return;
      }
    } catch {
      // Not listening yet
    }
    await new Promise(resolve => setTimeout(resolve, READY_INTERVAL_MS));
  }
  throw new Error(`${containerName} is not ready at ${endpoint}`);
}

async function getLogs(containerName: string): Promise<string> {
  return execFileAsync('docker', ['logs', containerName]).then(
    ({ stdout, stderr }) => `${stdout}${stderr}`.trim(),
    () => 'unavailable'
  );
}
