const path = require('path');
const { getLoadablePath } = require('sqlite-vec');
const sqlite3 = require('sqlite3').verbose();

let db = null;

function getDb() {
  return db;
}

function initDatabase(dbPath) {
  console.log('[DB] initDatabase: starting', { dbPath });
  return new Promise((resolve, reject) => {
    db = new sqlite3.Database(dbPath, (err) => {
      if (err) {
        console.error('Error in initDatabase (open):', err);
        return reject(err);
      }

      db.loadExtension(getLoadablePath(), (extErr) => {
        if (extErr) {
          console.error('Error in initDatabase (loadExtension):', extErr);
          return reject(extErr);
        }

        db.serialize(() => {
          db.run(`
            CREATE TABLE IF NOT EXISTS brainstorms (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              text TEXT NOT NULL,
              project_tags TEXT,
              created_at INTEGER DEFAULT (strftime('%s', 'now'))
            )
          `);

          db.run("ALTER TABLE brainstorms ADD COLUMN persona TEXT DEFAULT 'Global'", (alterErr) => {
            if (alterErr && !alterErr.message.includes('duplicate column')) {
              console.warn('[DB] ALTER TABLE persona:', alterErr.message);
            } else if (!alterErr) {
              console.log('[DB] Added persona column to brainstorms table');
            }
          });

          db.run("UPDATE brainstorms SET persona = 'Global' WHERE persona IS NULL", (updateErr) => {
            if (updateErr) console.warn('[DB] Backfill persona:', updateErr.message);
          });

          db.run(`
            CREATE TABLE IF NOT EXISTS persona_settings (
              name TEXT PRIMARY KEY,
              model TEXT,
              isolate INTEGER DEFAULT 0
            )
          `);

          db.run("ALTER TABLE persona_settings ADD COLUMN context_length INTEGER DEFAULT 8192", (alterErr) => {
            if (alterErr && !alterErr.message.includes('duplicate column')) {
              console.warn('[DB] ALTER TABLE context_length:', alterErr.message);
            }
          });

          db.run("ALTER TABLE persona_settings ADD COLUMN thinking INTEGER DEFAULT 0", (alterErr) => {
            if (alterErr && !alterErr.message.includes('duplicate column')) {
              console.warn('[DB] ALTER TABLE thinking:', alterErr.message);
            }
          });

          // Short-term memory: the running conversation per persona, so it survives restarts.
          db.run(`
            CREATE TABLE IF NOT EXISTS chat_messages (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              persona TEXT NOT NULL,
              role TEXT NOT NULL,
              content TEXT NOT NULL,
              images TEXT,
              created_at INTEGER DEFAULT (strftime('%s', 'now'))
            )
          `);
          db.run('CREATE INDEX IF NOT EXISTS idx_chat_messages_persona ON chat_messages (persona, id)');

          db.run(`
            CREATE VIRTUAL TABLE IF NOT EXISTS vec_brainstorms USING vec0(
              brainstorm_id INTEGER PRIMARY KEY,
              embedding float[384] distance_metric=cosine
            )
          `, (vtErr) => {
            if (vtErr) {
              console.warn('vec0 table may already exist or schema differs:', vtErr.message);
            }
            console.log('[DB] initDatabase: complete');
            resolve();
          });
        });
      });
    });
  });
}

async function ingestBrainstorm(text, projectTags = [], persona = 'Global') {
  console.log('[DB] ingestBrainstorm: starting', { textLength: text?.length, textPreview: text?.slice(0, 80), persona });
  const { embedText } = await import('./embeddings.js');
  return new Promise(async (resolve, reject) => {
    try {
      const embedding = await embedText(text);
      console.log('[DB] ingestBrainstorm: embedding computed', { dim: embedding?.length });
      const tagsStr = Array.isArray(projectTags) ? projectTags.join(',') : String(projectTags);

      db.run(
        'INSERT INTO brainstorms (text, project_tags, persona) VALUES (?, ?, ?)',
        [text, tagsStr, persona],
        function (err) {
          if (err) {
            console.error('Error in ingestBrainstorm (INSERT brainstorms):', err);
            return reject(err);
          }
          const id = this.lastID;

          const vecJson = JSON.stringify(Array.from(embedding));
          db.run(
            'INSERT INTO vec_brainstorms (brainstorm_id, embedding) VALUES (?, ?)',
            [id, vecJson],
            (vecErr) => {
              if (vecErr) {
                console.error('Error in ingestBrainstorm (INSERT vec_brainstorms):', vecErr);
                db.run('DELETE FROM brainstorms WHERE id = ?', [id]);
                return reject(vecErr);
              }
              console.log('[DB] ingestBrainstorm: saved successfully', { id });
              resolve(id);
            }
          );
        }
      );
    } catch (e) {
      console.error('Error in ingestBrainstorm:', e);
      reject(e);
    }
  });
}

async function retrieveSimilar(query, limit = 5, options = {}) {
  const { persona, isolate } = options;
  console.log('[DB] retrieveSimilar: starting', { query, limit, persona, isolate });
  const { embedText } = await import('./embeddings.js');
  return new Promise(async (resolve, reject) => {
    try {
      const queryEmbedding = await embedText(query);
      const vecJson = JSON.stringify(Array.from(queryEmbedding));
      console.log('[DB] retrieveSimilar: query embedding computed', { dim: queryEmbedding?.length });

      // Filter by persona BEFORE ranking. A vec0 KNN query (MATCH + k) picks the k nearest rows
      // first and the JOIN's WHERE runs afterwards, so an isolated persona could get few or no
      // results when other personas' memories are closer. A filtered exact scan avoids that and
      // is fast at personal-chat scale.
      //   isolated persona  -> its own memories + shared Global ones
      //   shared persona    -> Global memories only (never another persona's isolated memories)
      const sql = isolate
        ? `SELECT b.id, b.text, b.project_tags, b.created_at,
                  vec_distance_cosine(v.embedding, ?) AS distance
           FROM brainstorms b
           JOIN vec_brainstorms v ON v.brainstorm_id = b.id
           WHERE b.persona = ? OR b.persona = 'Global'
           ORDER BY distance ASC
           LIMIT ?`
        : `SELECT b.id, b.text, b.project_tags, b.created_at,
                  vec_distance_cosine(v.embedding, ?) AS distance
           FROM brainstorms b
           JOIN vec_brainstorms v ON v.brainstorm_id = b.id
           WHERE b.persona = 'Global'
           ORDER BY distance ASC
           LIMIT ?`;
      const params = isolate ? [vecJson, persona || 'Global', limit] : [vecJson, limit];

      db.all(sql, params,
        (err, rows) => {
          if (err) {
            console.error('Error in retrieveSimilar:', err);
            return reject(err);
          }
          const results = rows || [];
          const relevantRows = results.filter(row => row.distance < 0.75);
          console.log('[DB] retrieveSimilar: retrieved rows', results.map(r => ({
            id: r.id,
            textPreview: r.text?.slice(0, 60),
            distance: r.distance,
          })));
          console.log('[DB] retrieveSimilar: after distance filter (<0.75)', relevantRows.length);
          resolve(relevantRows);
        }
      );
    } catch (e) {
      console.error('Error in retrieveSimilar:', e);
      reject(e);
    }
  });
}

function savePersonaSettings(name, model, isolate, contextLength, thinking) {
  return new Promise((resolve, reject) => {
    if (!db) return reject(new Error('Database not initialized'));
    const isolateInt = isolate ? 1 : 0;
    const ctx = contextLength ?? 8192;
    const thinkingInt = thinking ? 1 : 0;
    db.run(
      'INSERT OR REPLACE INTO persona_settings (name, model, isolate, context_length, thinking) VALUES (?, ?, ?, ?, ?)',
      [name, model || null, isolateInt, ctx, thinkingInt],
      (err) => {
        if (err) return reject(err);
        resolve();
      }
    );
  });
}

function getPersonaSettings(name) {
  return new Promise((resolve, reject) => {
    if (!db) return reject(new Error('Database not initialized'));
    db.get('SELECT name, model, isolate, context_length, thinking FROM persona_settings WHERE name = ?', [name], (err, row) => {
      if (err) return reject(err);
      if (row && row.context_length == null) row.context_length = 8192;
      if (row && row.thinking == null) row.thinking = 0;
      resolve(row || null);
    });
  });
}

function saveChatMessage(persona, role, content, images = null) {
  return new Promise((resolve, reject) => {
    if (!db) return reject(new Error('Database not initialized'));
    const imagesJson = Array.isArray(images) && images.length ? JSON.stringify(images) : null;
    db.run(
      'INSERT INTO chat_messages (persona, role, content, images) VALUES (?, ?, ?, ?)',
      [persona || 'Global', role, content ?? '', imagesJson],
      function (err) {
        if (err) return reject(err);
        resolve(this.lastID);
      }
    );
  });
}

// Returns the most recent `limit` messages for a persona, oldest first.
function getChatHistory(persona, limit = 200) {
  return new Promise((resolve, reject) => {
    if (!db) return reject(new Error('Database not initialized'));
    db.all(
      `SELECT role, content, images FROM (
         SELECT id, role, content, images FROM chat_messages
         WHERE persona = ? ORDER BY id DESC LIMIT ?
       ) ORDER BY id ASC`,
      [persona || 'Global', limit],
      (err, rows) => {
        if (err) return reject(err);
        resolve((rows || []).map((r) => {
          const msg = { role: r.role, content: r.content };
          if (r.images) {
            try { msg.images = JSON.parse(r.images); } catch { /* ignore bad row */ }
          }
          return msg;
        }));
      }
    );
  });
}

function clearChatHistory(persona) {
  return new Promise((resolve, reject) => {
    if (!db) return reject(new Error('Database not initialized'));
    db.run('DELETE FROM chat_messages WHERE persona = ?', [persona || 'Global'], (err) => {
      if (err) return reject(err);
      resolve();
    });
  });
}

function clearMemory() {
  return new Promise((resolve, reject) => {
    if (!db) {
      return reject(new Error('Database not initialized'));
    }
    db.serialize(() => {
      db.run('DELETE FROM vec_brainstorms', (vecErr) => {
        if (vecErr) {
          console.error('Error in clearMemory (vec_brainstorms):', vecErr);
          return reject(vecErr);
        }
        db.run('DELETE FROM brainstorms', (brainErr) => {
          if (brainErr) {
            console.error('Error in clearMemory (brainstorms):', brainErr);
            return reject(brainErr);
          }
          console.log('[DB] clearMemory: complete');
          resolve();
        });
      });
    });
  });
}

function cleanOrphanedPersonas(validPersonaNames) {
  return new Promise((resolve, reject) => {
    if (!db) return reject(new Error('Database not initialized'));
    const validSet = new Set(Array.isArray(validPersonaNames) ? validPersonaNames : [...validPersonaNames]);
    validSet.add('Global');

    db.all(
      "SELECT DISTINCT persona FROM brainstorms WHERE persona IS NOT NULL AND persona != '' UNION SELECT name FROM persona_settings WHERE name IS NOT NULL AND name != '' UNION SELECT DISTINCT persona FROM chat_messages WHERE persona IS NOT NULL AND persona != ''",
      [],
      (err, rows) => {
        if (err) return reject(err);
        const dbPersonas = [...new Set((rows || []).map((r) => r.persona ?? r.name).filter(Boolean))];
        const orphaned = dbPersonas.filter((p) => !validSet.has(p));
        if (orphaned.length === 0) {
          console.log('[DB] cleanOrphanedPersonas: no orphaned personas');
          return resolve();
        }

        db.serialize(() => {
          let completed = 0;
          const total = orphaned.length;
          const checkDone = () => {
            completed++;
            if (completed >= total) {
              console.log('[DB] cleanOrphanedPersonas: purged', orphaned);
              resolve();
            }
          };

          orphaned.forEach((persona) => {
            db.run('DELETE FROM vec_brainstorms WHERE brainstorm_id IN (SELECT id FROM brainstorms WHERE persona = ?)', [persona], (vecErr) => {
              if (vecErr) console.warn('[DB] cleanOrphanedPersonas vec delete:', vecErr.message);
              db.run('DELETE FROM brainstorms WHERE persona = ?', [persona], (bErr) => {
                if (bErr) console.warn('[DB] cleanOrphanedPersonas brainstorms delete:', bErr.message);
                db.run('DELETE FROM persona_settings WHERE name = ?', [persona], (pErr) => {
                  if (pErr) console.warn('[DB] cleanOrphanedPersonas persona_settings delete:', pErr.message);
                  db.run('DELETE FROM chat_messages WHERE persona = ?', [persona], (cErr) => {
                    if (cErr) console.warn('[DB] cleanOrphanedPersonas chat_messages delete:', cErr.message);
                    checkDone();
                  });
                });
              });
            });
          });
        });
      }
    );
  });
}

module.exports = { getDb, initDatabase, ingestBrainstorm, retrieveSimilar, clearMemory, savePersonaSettings, getPersonaSettings, cleanOrphanedPersonas, saveChatMessage, getChatHistory, clearChatHistory };
