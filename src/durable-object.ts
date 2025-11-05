interface Env {
  AI: any;
}

interface FileMetadata {
  id: number;
  filename: string;
  text: string;
  userId: string;
  fileType: string;
  fileSize: number;
  embedding: string;
  createdAt: string;
}

interface WebSocketClient {
  ws: WebSocket;
  userId: string;
}

export class SemanticStore implements DurableObject {
  private sql: SqlStorage;
  private state: DurableObjectState;
  private env: Env;
  private sessions: Map<WebSocket, WebSocketClient>;

  constructor(state: DurableObjectState, env: Env) {
    this.state = state;
    this.env = env;
    this.sql = state.storage.sql;
    this.sessions = new Map();

    // Initialize database tables
    this.initDatabase();
  }

  private initDatabase() {
    // Create files table with embeddings
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS files (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        filename TEXT NOT NULL,
        text TEXT,
        userId TEXT NOT NULL,
        fileType TEXT,
        fileSize INTEGER,
        embedding TEXT,
        createdAt TEXT DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Create users table
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        userId TEXT UNIQUE NOT NULL,
        username TEXT,
        email TEXT,
        createdAt TEXT DEFAULT CURRENT_TIMESTAMP,
        lastActive TEXT DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Create search history table
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS search_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        userId TEXT NOT NULL,
        query TEXT NOT NULL,
        resultsCount INTEGER,
        searchedAt TEXT DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Create indexes for better performance
    this.sql.exec(`CREATE INDEX IF NOT EXISTS idx_files_userId ON files(userId)`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS idx_users_userId ON users(userId)`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS idx_search_userId ON search_history(userId)`);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    // Handle WebSocket upgrade
    if (request.headers.get('Upgrade') === 'websocket') {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);

      await this.handleWebSocket(server);

      return new Response(null, {
        status: 101,
        webSocket: client,
      });
    }

    // Handle REST API endpoints
    if (url.pathname === '/index' && request.method === 'POST') {
      return await this.handleIndex(request);
    }

    if (url.pathname === '/search' && request.method === 'POST') {
      return await this.handleSearch(request);
    }

    if (url.pathname === '/user' && request.method === 'GET') {
      return await this.handleGetUser(request);
    }

    if (url.pathname === '/user' && request.method === 'POST') {
      return await this.handleUpdateUser(request);
    }

    if (url.pathname === '/stats' && request.method === 'GET') {
      return await this.handleGetStats();
    }

    return new Response('Not Found', { status: 404 });
  }

  private async handleWebSocket(ws: WebSocket) {
    ws.accept();

    const client: WebSocketClient = {
      ws,
      userId: '',
    };

    this.sessions.set(ws, client);

    ws.addEventListener('message', async (event) => {
      try {
        const data = JSON.parse(event.data as string);

        switch (data.type) {
          case 'register':
            client.userId = data.userId;
            await this.registerUser(data.userId);
            ws.send(JSON.stringify({
              type: 'registered',
              userId: data.userId,
              message: 'Connected to Semantic Store'
            }));
            break;

          case 'search':
            const results = await this.performSemanticSearch(data.query, data.userId);
            ws.send(JSON.stringify({
              type: 'search_results',
              results
            }));
            break;

          case 'ping':
            ws.send(JSON.stringify({ type: 'pong' }));
            break;

          default:
            ws.send(JSON.stringify({
              type: 'error',
              message: 'Unknown message type'
            }));
        }
      } catch (error) {
        ws.send(JSON.stringify({
          type: 'error',
          message: `Error: ${error}`
        }));
      }
    });

    ws.addEventListener('close', () => {
      this.sessions.delete(ws);
    });

    ws.addEventListener('error', () => {
      this.sessions.delete(ws);
    });
  }

  private async handleIndex(request: Request): Promise<Response> {
    try {
      const { filename, text, userId, fileType, fileSize } = await request.json();

      if (!filename || !userId) {
        return new Response(JSON.stringify({ error: 'Missing required fields' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      // Generate embedding using Cloudflare AI
      let embedding = '';
      if (text && this.env.AI) {
        try {
          const embeddings = await this.env.AI.run('@cf/baai/bge-base-en-v1.5', {
            text: text.substring(0, 5000) // Limit text length for embedding
          });

          if (embeddings && embeddings.data && embeddings.data.length > 0) {
            embedding = JSON.stringify(embeddings.data[0]);
          }
        } catch (aiError) {
          console.error('AI embedding error:', aiError);
          // Continue without embedding
        }
      }

      // Insert file metadata into database
      const result = this.sql.exec(`
        INSERT INTO files (filename, text, userId, fileType, fileSize, embedding)
        VALUES (?, ?, ?, ?, ?, ?)
      `, filename, text || '', userId, fileType || '', fileSize || 0, embedding);

      // Register/update user
      await this.registerUser(userId);

      return new Response(JSON.stringify({
        success: true,
        fileId: result.lastRowId,
        message: 'File indexed successfully'
      }), {
        headers: { 'Content-Type': 'application/json' },
      });
    } catch (error) {
      console.error('Index error:', error);
      return new Response(JSON.stringify({ error: `Failed to index file: ${error}` }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    }
  }

  private async handleSearch(request: Request): Promise<Response> {
    try {
      const { query, userId } = await request.json();

      if (!query) {
        return new Response(JSON.stringify({ error: 'No query provided' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      const results = await this.performSemanticSearch(query, userId);

      return new Response(JSON.stringify({ results }), {
        headers: { 'Content-Type': 'application/json' },
      });
    } catch (error) {
      console.error('Search error:', error);
      return new Response(JSON.stringify({ error: `Search failed: ${error}` }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    }
  }

  private async performSemanticSearch(query: string, userId?: string): Promise<any[]> {
    try {
      let queryEmbedding: number[] | null = null;

      // Generate query embedding
      if (this.env.AI) {
        try {
          const embeddings = await this.env.AI.run('@cf/baai/bge-base-en-v1.5', {
            text: query
          });

          if (embeddings && embeddings.data && embeddings.data.length > 0) {
            queryEmbedding = embeddings.data[0];
          }
        } catch (aiError) {
          console.error('AI query embedding error:', aiError);
        }
      }

      // Get all files from database
      const files = this.sql.exec(`
        SELECT * FROM files
        ORDER BY createdAt DESC
      `).toArray() as FileMetadata[];

      let results: any[] = [];

      if (queryEmbedding) {
        // Perform semantic search using cosine similarity
        results = files.map(file => {
          let similarity = 0;

          if (file.embedding) {
            try {
              const fileEmbedding = JSON.parse(file.embedding);
              similarity = this.cosineSimilarity(queryEmbedding!, fileEmbedding);
            } catch (e) {
              console.error('Error parsing embedding:', e);
            }
          }

          return {
            ...file,
            embedding: undefined, // Don't send embedding back
            similarity
          };
        }).filter(f => f.similarity > 0.3) // Filter by similarity threshold
          .sort((a, b) => b.similarity - a.similarity)
          .slice(0, 10); // Top 10 results
      } else {
        // Fallback to text-based search
        const lowerQuery = query.toLowerCase();
        results = files.filter(file =>
          file.filename.toLowerCase().includes(lowerQuery) ||
          (file.text && file.text.toLowerCase().includes(lowerQuery))
        ).slice(0, 10);
      }

      // Record search in history
      if (userId) {
        this.sql.exec(`
          INSERT INTO search_history (userId, query, resultsCount)
          VALUES (?, ?, ?)
        `, userId, query, results.length);

        await this.updateUserActivity(userId);
      }

      return results;
    } catch (error) {
      console.error('Semantic search error:', error);
      // Fallback to simple text search
      const lowerQuery = query.toLowerCase();
      const files = this.sql.exec(`
        SELECT * FROM files
        WHERE LOWER(filename) LIKE ? OR LOWER(text) LIKE ?
        ORDER BY createdAt DESC
        LIMIT 10
      `, `%${lowerQuery}%`, `%${lowerQuery}%`).toArray();

      return files.map(f => ({ ...f, embedding: undefined }));
    }
  }

  private cosineSimilarity(a: number[], b: number[]): number {
    if (a.length !== b.length) return 0;

    let dotProduct = 0;
    let normA = 0;
    let normB = 0;

    for (let i = 0; i < a.length; i++) {
      dotProduct += a[i] * b[i];
      normA += a[i] * a[i];
      normB += b[i] * b[i];
    }

    const denominator = Math.sqrt(normA) * Math.sqrt(normB);
    return denominator === 0 ? 0 : dotProduct / denominator;
  }

  private async registerUser(userId: string): Promise<void> {
    try {
      this.sql.exec(`
        INSERT INTO users (userId, lastActive)
        VALUES (?, CURRENT_TIMESTAMP)
        ON CONFLICT(userId) DO UPDATE SET lastActive = CURRENT_TIMESTAMP
      `, userId);
    } catch (error) {
      console.error('Error registering user:', error);
    }
  }

  private async updateUserActivity(userId: string): Promise<void> {
    try {
      this.sql.exec(`
        UPDATE users SET lastActive = CURRENT_TIMESTAMP WHERE userId = ?
      `, userId);
    } catch (error) {
      console.error('Error updating user activity:', error);
    }
  }

  private async handleGetUser(request: Request): Promise<Response> {
    try {
      const url = new URL(request.url);
      const userId = url.searchParams.get('userId');

      if (!userId) {
        return new Response(JSON.stringify({ error: 'userId required' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      const user = this.sql.exec(`
        SELECT * FROM users WHERE userId = ?
      `, userId).one();

      if (!user) {
        return new Response(JSON.stringify({ error: 'User not found' }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      return new Response(JSON.stringify(user), {
        headers: { 'Content-Type': 'application/json' },
      });
    } catch (error) {
      return new Response(JSON.stringify({ error: `Failed to get user: ${error}` }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    }
  }

  private async handleUpdateUser(request: Request): Promise<Response> {
    try {
      const { userId, username, email } = await request.json();

      if (!userId) {
        return new Response(JSON.stringify({ error: 'userId required' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      this.sql.exec(`
        INSERT INTO users (userId, username, email, lastActive)
        VALUES (?, ?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(userId) DO UPDATE SET
          username = COALESCE(?, username),
          email = COALESCE(?, email),
          lastActive = CURRENT_TIMESTAMP
      `, userId, username, email, username, email);

      return new Response(JSON.stringify({ success: true }), {
        headers: { 'Content-Type': 'application/json' },
      });
    } catch (error) {
      return new Response(JSON.stringify({ error: `Failed to update user: ${error}` }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    }
  }

  private async handleGetStats(): Promise<Response> {
    try {
      const stats = {
        totalFiles: this.sql.exec(`SELECT COUNT(*) as count FROM files`).one()?.count || 0,
        totalUsers: this.sql.exec(`SELECT COUNT(*) as count FROM users`).one()?.count || 0,
        totalSearches: this.sql.exec(`SELECT COUNT(*) as count FROM search_history`).one()?.count || 0,
        activeConnections: this.sessions.size,
        recentFiles: this.sql.exec(`
          SELECT filename, userId, createdAt
          FROM files
          ORDER BY createdAt DESC
          LIMIT 5
        `).toArray(),
        recentSearches: this.sql.exec(`
          SELECT query, userId, resultsCount, searchedAt
          FROM search_history
          ORDER BY searchedAt DESC
          LIMIT 5
        `).toArray(),
      };

      return new Response(JSON.stringify(stats), {
        headers: { 'Content-Type': 'application/json' },
      });
    } catch (error) {
      return new Response(JSON.stringify({ error: `Failed to get stats: ${error}` }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    }
  }
}
