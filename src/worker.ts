import { SemanticStore } from './durable-object';

export { SemanticStore };

interface Env {
  FILE_BUCKET: R2Bucket;
  SEMANTIC_STORE: DurableObjectNamespace;
  AI: any;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    // CORS headers
    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    };

    // Handle CORS preflight
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders });
    }

    try {
      // Serve React app
      if (path === '/' || path === '/index.html') {
        return new Response(getReactApp(), {
          headers: {
            'Content-Type': 'text/html',
            ...corsHeaders
          },
        });
      }

      // Upload file to R2
      if (path === '/api/upload' && request.method === 'POST') {
        return await handleUpload(request, env, corsHeaders);
      }

      // List files from R2
      if (path === '/api/files' && request.method === 'GET') {
        return await handleListFiles(env, corsHeaders);
      }

      // Download file from R2
      if (path.startsWith('/api/download/') && request.method === 'GET') {
        const filename = path.replace('/api/download/', '');
        return await handleDownload(filename, env, corsHeaders);
      }

      // WebSocket connection to Durable Object
      if (path === '/api/ws') {
        return await handleWebSocket(request, env);
      }

      // Search endpoint (also connects to DO)
      if (path === '/api/search' && request.method === 'POST') {
        return await handleSearch(request, env, corsHeaders);
      }

      return new Response('Not Found', { status: 404, headers: corsHeaders });
    } catch (error) {
      console.error('Error:', error);
      return new Response(`Error: ${error}`, {
        status: 500,
        headers: corsHeaders
      });
    }
  },
};

async function handleUpload(request: Request, env: Env, corsHeaders: Record<string, string>): Promise<Response> {
  const formData = await request.formData();
  const file = formData.get('file') as File;
  const userId = formData.get('userId') as string || 'anonymous';

  if (!file) {
    return new Response(JSON.stringify({ error: 'No file provided' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json', ...corsHeaders },
    });
  }

  const filename = file.name;
  const fileBuffer = await file.arrayBuffer();

  // Upload to R2
  await env.FILE_BUCKET.put(filename, fileBuffer, {
    httpMetadata: {
      contentType: file.type,
    },
    customMetadata: {
      uploadedBy: userId,
      uploadedAt: new Date().toISOString(),
    },
  });

  // Generate embeddings and store metadata in Durable Object
  const text = await extractText(file);
  const id = env.SEMANTIC_STORE.idFromName('default');
  const stub = env.SEMANTIC_STORE.get(id);

  // Store file metadata via DO
  const doResponse = await stub.fetch('http://do/index', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      filename,
      text,
      userId,
      fileType: file.type,
      fileSize: file.size,
    }),
  });

  if (!doResponse.ok) {
    const error = await doResponse.text();
    return new Response(JSON.stringify({ error: `Failed to index file: ${error}` }), {
      status: 500,
      headers: { 'Content-Type': 'application/json', ...corsHeaders },
    });
  }

  return new Response(JSON.stringify({
    success: true,
    filename,
    message: 'File uploaded and indexed successfully'
  }), {
    headers: { 'Content-Type': 'application/json', ...corsHeaders },
  });
}

async function handleListFiles(env: Env, corsHeaders: Record<string, string>): Promise<Response> {
  const listed = await env.FILE_BUCKET.list();

  const files = listed.objects.map(obj => ({
    name: obj.key,
    size: obj.size,
    uploaded: obj.uploaded,
    customMetadata: obj.customMetadata,
  }));

  return new Response(JSON.stringify({ files }), {
    headers: { 'Content-Type': 'application/json', ...corsHeaders },
  });
}

async function handleDownload(filename: string, env: Env, corsHeaders: Record<string, string>): Promise<Response> {
  const object = await env.FILE_BUCKET.get(filename);

  if (!object) {
    return new Response('File not found', { status: 404, headers: corsHeaders });
  }

  const headers = new Headers(corsHeaders);
  object.writeHttpMetadata(headers);
  headers.set('Content-Disposition', `attachment; filename="${filename}"`);

  return new Response(object.body, { headers });
}

async function handleWebSocket(request: Request, env: Env): Promise<Response> {
  const upgradeHeader = request.headers.get('Upgrade');
  if (!upgradeHeader || upgradeHeader !== 'websocket') {
    return new Response('Expected Upgrade: websocket', { status: 426 });
  }

  const id = env.SEMANTIC_STORE.idFromName('default');
  const stub = env.SEMANTIC_STORE.get(id);

  return stub.fetch(request);
}

async function handleSearch(request: Request, env: Env, corsHeaders: Record<string, string>): Promise<Response> {
  const { query, userId } = await request.json();

  if (!query) {
    return new Response(JSON.stringify({ error: 'No query provided' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json', ...corsHeaders },
    });
  }

  const id = env.SEMANTIC_STORE.idFromName('default');
  const stub = env.SEMANTIC_STORE.get(id);

  const response = await stub.fetch('http://do/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, userId }),
  });

  const results = await response.json();

  return new Response(JSON.stringify(results), {
    headers: { 'Content-Type': 'application/json', ...corsHeaders },
  });
}

async function extractText(file: File): Promise<string> {
  if (file.type.startsWith('text/')) {
    return await file.text();
  }

  // For other file types, return filename and type as metadata
  return `File: ${file.name}, Type: ${file.type}`;
}

function getReactApp(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>CFStore - Semantic File Storage</title>
  <script crossorigin src="https://unpkg.com/react@18/umd/react.production.min.js"></script>
  <script crossorigin src="https://unpkg.com/react-dom@18/umd/react-dom.production.min.js"></script>
  <script src="https://unpkg.com/@babel/standalone/babel.min.js"></script>
  <style>
    * {
      margin: 0;
      padding: 0;
      box-sizing: border-box;
    }

    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;
      background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
      min-height: 100vh;
      padding: 20px;
    }

    .container {
      max-width: 1200px;
      margin: 0 auto;
    }

    .header {
      background: white;
      padding: 30px;
      border-radius: 12px;
      box-shadow: 0 10px 40px rgba(0, 0, 0, 0.1);
      margin-bottom: 30px;
      text-align: center;
    }

    .header h1 {
      color: #667eea;
      font-size: 2.5em;
      margin-bottom: 10px;
    }

    .header p {
      color: #666;
      font-size: 1.1em;
    }

    .card {
      background: white;
      padding: 30px;
      border-radius: 12px;
      box-shadow: 0 10px 40px rgba(0, 0, 0, 0.1);
      margin-bottom: 30px;
    }

    .card h2 {
      color: #333;
      margin-bottom: 20px;
      font-size: 1.8em;
    }

    .upload-area {
      border: 3px dashed #667eea;
      border-radius: 8px;
      padding: 40px;
      text-align: center;
      cursor: pointer;
      transition: all 0.3s ease;
      background: #f8f9ff;
    }

    .upload-area:hover {
      background: #f0f2ff;
      border-color: #764ba2;
    }

    .upload-area.dragging {
      background: #e8ebff;
      border-color: #764ba2;
    }

    .upload-icon {
      font-size: 3em;
      margin-bottom: 15px;
    }

    input[type="text"],
    input[type="file"] {
      width: 100%;
      padding: 12px;
      border: 2px solid #e0e0e0;
      border-radius: 8px;
      font-size: 1em;
      margin-bottom: 15px;
      transition: border-color 0.3s ease;
    }

    input[type="text"]:focus,
    input[type="file"]:focus {
      outline: none;
      border-color: #667eea;
    }

    button {
      background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
      color: white;
      border: none;
      padding: 12px 30px;
      border-radius: 8px;
      font-size: 1em;
      cursor: pointer;
      transition: transform 0.2s ease, box-shadow 0.2s ease;
      font-weight: 600;
    }

    button:hover {
      transform: translateY(-2px);
      box-shadow: 0 5px 20px rgba(102, 126, 234, 0.4);
    }

    button:active {
      transform: translateY(0);
    }

    button:disabled {
      opacity: 0.6;
      cursor: not-allowed;
      transform: none;
    }

    .search-container {
      display: flex;
      gap: 10px;
      margin-bottom: 20px;
    }

    .search-container input {
      flex: 1;
      margin: 0;
    }

    .results {
      margin-top: 20px;
    }

    .result-item {
      background: #f8f9ff;
      padding: 20px;
      border-radius: 8px;
      margin-bottom: 15px;
      border-left: 4px solid #667eea;
      transition: transform 0.2s ease;
    }

    .result-item:hover {
      transform: translateX(5px);
    }

    .result-item h3 {
      color: #667eea;
      margin-bottom: 10px;
    }

    .result-item p {
      color: #666;
      margin-bottom: 5px;
    }

    .result-item .score {
      display: inline-block;
      background: #667eea;
      color: white;
      padding: 4px 12px;
      border-radius: 20px;
      font-size: 0.9em;
      margin-top: 10px;
    }

    .file-list {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(250px, 1fr));
      gap: 15px;
      margin-top: 20px;
    }

    .file-item {
      background: #f8f9ff;
      padding: 15px;
      border-radius: 8px;
      border: 2px solid #e0e0e0;
      transition: all 0.2s ease;
    }

    .file-item:hover {
      border-color: #667eea;
      transform: translateY(-2px);
      box-shadow: 0 5px 15px rgba(0, 0, 0, 0.1);
    }

    .file-item h4 {
      color: #333;
      margin-bottom: 10px;
      word-break: break-all;
    }

    .file-item p {
      color: #666;
      font-size: 0.9em;
      margin-bottom: 5px;
    }

    .status {
      padding: 15px;
      border-radius: 8px;
      margin-bottom: 15px;
      animation: slideIn 0.3s ease;
    }

    @keyframes slideIn {
      from {
        transform: translateY(-10px);
        opacity: 0;
      }
      to {
        transform: translateY(0);
        opacity: 1;
      }
    }

    .status.success {
      background: #d4edda;
      color: #155724;
      border-left: 4px solid #28a745;
    }

    .status.error {
      background: #f8d7da;
      color: #721c24;
      border-left: 4px solid #dc3545;
    }

    .status.info {
      background: #d1ecf1;
      color: #0c5460;
      border-left: 4px solid #17a2b8;
    }

    .ws-status {
      display: inline-block;
      padding: 5px 15px;
      border-radius: 20px;
      font-size: 0.9em;
      font-weight: 600;
      margin-top: 10px;
    }

    .ws-status.connected {
      background: #d4edda;
      color: #155724;
    }

    .ws-status.disconnected {
      background: #f8d7da;
      color: #721c24;
    }

    .tab-container {
      display: flex;
      gap: 10px;
      margin-bottom: 20px;
    }

    .tab {
      padding: 10px 20px;
      background: #e0e0e0;
      border: none;
      border-radius: 8px 8px 0 0;
      cursor: pointer;
      font-weight: 600;
      transition: background 0.3s ease;
    }

    .tab.active {
      background: white;
      color: #667eea;
    }

    .loading {
      text-align: center;
      padding: 20px;
      color: #667eea;
    }

    .spinner {
      border: 3px solid #f3f3f3;
      border-top: 3px solid #667eea;
      border-radius: 50%;
      width: 40px;
      height: 40px;
      animation: spin 1s linear infinite;
      margin: 0 auto;
    }

    @keyframes spin {
      0% { transform: rotate(0deg); }
      100% { transform: rotate(360deg); }
    }
  </style>
</head>
<body>
  <div id="root"></div>

  <script type="text/babel">
    const { useState, useEffect, useRef } = React;

    function App() {
      const [userId, setUserId] = useState('user-' + Math.random().toString(36).substr(2, 9));
      const [file, setFile] = useState(null);
      const [uploading, setUploading] = useState(false);
      const [message, setMessage] = useState(null);
      const [searchQuery, setSearchQuery] = useState('');
      const [searchResults, setSearchResults] = useState([]);
      const [searching, setSearching] = useState(false);
      const [files, setFiles] = useState([]);
      const [loadingFiles, setLoadingFiles] = useState(false);
      const [wsStatus, setWsStatus] = useState('disconnected');
      const [activeTab, setActiveTab] = useState('upload');
      const [dragging, setDragging] = useState(false);
      const wsRef = useRef(null);
      const fileInputRef = useRef(null);

      useEffect(() => {
        connectWebSocket();
        loadFiles();
        return () => {
          if (wsRef.current) {
            wsRef.current.close();
          }
        };
      }, []);

      const connectWebSocket = () => {
        try {
          const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
          const ws = new WebSocket(\`\${protocol}//\${window.location.host}/api/ws\`);

          ws.onopen = () => {
            setWsStatus('connected');
            showMessage('WebSocket connected', 'success');
            ws.send(JSON.stringify({ type: 'register', userId }));
          };

          ws.onmessage = (event) => {
            const data = JSON.parse(event.data);
            console.log('WebSocket message:', data);

            if (data.type === 'search_results') {
              setSearchResults(data.results || []);
              setSearching(false);
            }
          };

          ws.onerror = (error) => {
            console.error('WebSocket error:', error);
            setWsStatus('disconnected');
          };

          ws.onclose = () => {
            setWsStatus('disconnected');
            setTimeout(connectWebSocket, 5000);
          };

          wsRef.current = ws;
        } catch (error) {
          console.error('Failed to connect WebSocket:', error);
          setWsStatus('disconnected');
        }
      };

      const showMessage = (text, type = 'info') => {
        setMessage({ text, type });
        setTimeout(() => setMessage(null), 5000);
      };

      const handleFileChange = (e) => {
        if (e.target.files && e.target.files[0]) {
          setFile(e.target.files[0]);
        }
      };

      const handleDragOver = (e) => {
        e.preventDefault();
        setDragging(true);
      };

      const handleDragLeave = (e) => {
        e.preventDefault();
        setDragging(false);
      };

      const handleDrop = (e) => {
        e.preventDefault();
        setDragging(false);
        if (e.dataTransfer.files && e.dataTransfer.files[0]) {
          setFile(e.dataTransfer.files[0]);
        }
      };

      const handleUpload = async () => {
        if (!file) {
          showMessage('Please select a file', 'error');
          return;
        }

        setUploading(true);
        const formData = new FormData();
        formData.append('file', file);
        formData.append('userId', userId);

        try {
          const response = await fetch('/api/upload', {
            method: 'POST',
            body: formData,
          });

          const result = await response.json();

          if (response.ok) {
            showMessage(\`File "\${file.name}" uploaded successfully!\`, 'success');
            setFile(null);
            if (fileInputRef.current) fileInputRef.current.value = '';
            loadFiles();
          } else {
            showMessage(\`Upload failed: \${result.error}\`, 'error');
          }
        } catch (error) {
          showMessage(\`Upload error: \${error.message}\`, 'error');
        } finally {
          setUploading(false);
        }
      };

      const handleSearch = async () => {
        if (!searchQuery.trim()) {
          showMessage('Please enter a search query', 'error');
          return;
        }

        setSearching(true);
        setSearchResults([]);

        if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
          wsRef.current.send(JSON.stringify({
            type: 'search',
            query: searchQuery,
            userId
          }));
        } else {
          try {
            const response = await fetch('/api/search', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ query: searchQuery, userId }),
            });

            const results = await response.json();
            setSearchResults(results.results || []);
          } catch (error) {
            showMessage(\`Search error: \${error.message}\`, 'error');
          } finally {
            setSearching(false);
          }
        }
      };

      const loadFiles = async () => {
        setLoadingFiles(true);
        try {
          const response = await fetch('/api/files');
          const data = await response.json();
          setFiles(data.files || []);
        } catch (error) {
          showMessage(\`Failed to load files: \${error.message}\`, 'error');
        } finally {
          setLoadingFiles(false);
        }
      };

      const handleDownload = (filename) => {
        window.location.href = \`/api/download/\${filename}\`;
      };

      return (
        <div className="container">
          <div className="header">
            <h1>🚀 CFStore</h1>
            <p>Semantic File Storage with Cloudflare Workers, R2, and Durable Objects</p>
            <div className={\`ws-status \${wsStatus}\`}>
              {wsStatus === 'connected' ? '🟢 Connected' : '🔴 Disconnected'}
            </div>
          </div>

          {message && (
            <div className={\`status \${message.type}\`}>
              {message.text}
            </div>
          )}

          <div className="card">
            <div className="tab-container">
              <button
                className={\`tab \${activeTab === 'upload' ? 'active' : ''}\`}
                onClick={() => setActiveTab('upload')}
              >
                📤 Upload
              </button>
              <button
                className={\`tab \${activeTab === 'search' ? 'active' : ''}\`}
                onClick={() => setActiveTab('search')}
              >
                🔍 Search
              </button>
              <button
                className={\`tab \${activeTab === 'files' ? 'active' : ''}\`}
                onClick={() => setActiveTab('files')}
              >
                📁 Files
              </button>
            </div>

            {activeTab === 'upload' && (
              <div>
                <h2>Upload File</h2>
                <input
                  type="text"
                  placeholder="User ID (optional)"
                  value={userId}
                  onChange={(e) => setUserId(e.target.value)}
                />

                <div
                  className={\`upload-area \${dragging ? 'dragging' : ''}\`}
                  onClick={() => fileInputRef.current?.click()}
                  onDragOver={handleDragOver}
                  onDragLeave={handleDragLeave}
                  onDrop={handleDrop}
                >
                  <div className="upload-icon">📄</div>
                  <p>{file ? \`Selected: \${file.name}\` : 'Click or drag file to upload'}</p>
                  <input
                    ref={fileInputRef}
                    type="file"
                    onChange={handleFileChange}
                    style={{ display: 'none' }}
                  />
                </div>

                <button onClick={handleUpload} disabled={!file || uploading}>
                  {uploading ? 'Uploading...' : 'Upload File'}
                </button>
              </div>
            )}

            {activeTab === 'search' && (
              <div>
                <h2>Semantic Search</h2>
                <div className="search-container">
                  <input
                    type="text"
                    placeholder="Enter search query..."
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    onKeyPress={(e) => e.key === 'Enter' && handleSearch()}
                  />
                  <button onClick={handleSearch} disabled={searching}>
                    {searching ? 'Searching...' : 'Search'}
                  </button>
                </div>

                {searching && (
                  <div className="loading">
                    <div className="spinner"></div>
                    <p>Searching...</p>
                  </div>
                )}

                <div className="results">
                  {searchResults.length > 0 ? (
                    searchResults.map((result, index) => (
                      <div key={index} className="result-item">
                        <h3>{result.filename}</h3>
                        <p><strong>Type:</strong> {result.fileType}</p>
                        <p><strong>Uploaded by:</strong> {result.userId}</p>
                        <p><strong>Size:</strong> {(result.fileSize / 1024).toFixed(2)} KB</p>
                        {result.similarity && (
                          <span className="score">
                            Similarity: {(result.similarity * 100).toFixed(1)}%
                          </span>
                        )}
                        <br />
                        <button
                          onClick={() => handleDownload(result.filename)}
                          style={{ marginTop: '10px' }}
                        >
                          Download
                        </button>
                      </div>
                    ))
                  ) : !searching && searchQuery ? (
                    <p style={{ textAlign: 'center', color: '#666', padding: '20px' }}>
                      No results found
                    </p>
                  ) : null}
                </div>
              </div>
            )}

            {activeTab === 'files' && (
              <div>
                <h2>All Files</h2>
                <button onClick={loadFiles} disabled={loadingFiles}>
                  {loadingFiles ? 'Loading...' : 'Refresh'}
                </button>

                {loadingFiles ? (
                  <div className="loading">
                    <div className="spinner"></div>
                    <p>Loading files...</p>
                  </div>
                ) : (
                  <div className="file-list">
                    {files.length > 0 ? (
                      files.map((file, index) => (
                        <div key={index} className="file-item">
                          <h4>{file.name}</h4>
                          <p><strong>Size:</strong> {(file.size / 1024).toFixed(2)} KB</p>
                          <p><strong>Uploaded:</strong> {new Date(file.uploaded).toLocaleDateString()}</p>
                          {file.customMetadata?.uploadedBy && (
                            <p><strong>By:</strong> {file.customMetadata.uploadedBy}</p>
                          )}
                          <button onClick={() => handleDownload(file.name)}>
                            Download
                          </button>
                        </div>
                      ))
                    ) : (
                      <p style={{ gridColumn: '1 / -1', textAlign: 'center', color: '#666' }}>
                        No files uploaded yet
                      </p>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      );
    }

    ReactDOM.render(<App />, document.getElementById('root'));
  </script>
</body>
</html>`;
}
