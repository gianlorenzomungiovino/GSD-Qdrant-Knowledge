const { execSync, spawn } = require('child_process');
const http = require('http');

class QdrantProcessManager {
  constructor(options = {}) {
    this.port = options.port || 6333;
    this.host = options.host || 'localhost';
    this.process = null;
  }

  /**
   * Check if Qdrant is reachable via HTTP health endpoint.
   */
  async isRunning() {
    return new Promise((resolve) => {
      const timeout = setTimeout(() => resolve(false), 2000);
      const req = http.get(
        `http://${this.host}:${this.port}/health`,
        { timeout: 1500 },
        (res) => {
          clearTimeout(timeout);
          resolve(res.statusCode === 200);
        }
      );
      req.on('error', () => clearTimeout(timeout) || resolve(false));
    });
  }

  /**
   * Start Qdrant if not already running.
   * Tries: Docker → local binary → error.
   */
  async start() {
    if (await this.isRunning()) {
      return { started: false, source: 'existing' };
    }

    // Try Docker
    try {
      await this._startViaDocker();
      if (await this.isRunning()) {
        return { started: true, source: 'docker' };
      }
    } catch (e) {
      // Docker not available, try local binary
    }

    // Try local binary
    try {
      await this._startViaLocalBinary();
      if (await this.isRunning()) {
        return { started: true, source: 'local' };
      }
    } catch (e) {
      // Local binary not available
    }

    throw new Error(
      `Qdrant is not running on ${this.host}:${this.port}.\n` +
      'Start it with: docker run -d -p 6333:6333 qdrant/qdrant\n' +
      'Or download from: https://qdrant.tech/documentation/quick-start/'
    );
  }

  /**
   * Stop Qdrant if we started it ourselves.
   */
  async stop() {
    if (this.process) {
      return new Promise((resolve) => {
        this.process.on('close', () => resolve());
        this.process.kill('SIGTERM');
      });
    }
    return Promise.resolve();
  }

  async _startViaDocker() {
    // Check if Docker is available
    execSync('docker --version', { stdio: 'pipe' });

    // Check if a Qdrant container is already running
    try {
      const containers = execSync(
        `docker ps --filter "ancestor=qdrant/qdrant" --filter "ancestor=qdrant/qdrant:latest" --format "{{.ID}}"`,
        { stdio: 'pipe' }
      ).toString().trim();

      if (containers) {
        // Container is running but not responding — restart it
        execSync('docker restart qdrant', { stdio: 'pipe' });
        // Wait for it to come up
        for (let i = 0; i < 30; i++) {
          await new Promise((r) => setTimeout(r, 1000));
          if (await this.isRunning()) return;
        }
      } else {
        // Start a new container
        execSync(
          'docker run -d --name qdrant -p 6333:6333 qdrant/qdrant',
          { stdio: 'pipe' }
        );
        // Wait for it to come up
        for (let i = 0; i < 60; i++) {
          await new Promise((r) => setTimeout(r, 1000));
          if (await this.isRunning()) return;
        }
      }
    } catch (e) {
      throw new Error('Docker not available or Qdrant container failed to start');
    }
  }

  async _startViaLocalBinary() {
    // Find qdrant binary
    let binary;
    try {
      binary = execSync('which qdrant', { stdio: 'pipe' }).toString().trim();
    } catch {
      throw new Error('Qdrant binary not found in PATH');
    }

    return new Promise((resolve, reject) => {
      this.process = spawn(binary, [], {
        detached: true,
        stdio: 'ignore',
      });

      this.process.on('error', (err) => {
        this.process = null;
        reject(err);
      });

      // Wait for Qdrant to be ready
      let attempts = 0;
      const check = setInterval(async () => {
        attempts++;
        if (await this.isRunning()) {
          clearInterval(check);
          resolve();
        }
        if (attempts > 30) {
          clearInterval(check);
          this.stop();
          reject(new Error('Qdrant local binary failed to start'));
        }
      }, 1000);
    });
  }
}

module.exports = { QdrantProcessManager };
