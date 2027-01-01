export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const view = url.searchParams.get('view') || 'front';
    const filterCat = Number(url.searchParams.get('cat') || 0);

    // ==========================================
    // 0. Shell Password 核心設定與雜湊工具函式
    // ==========================================
    const PASSWORD_SALT = 'my_website_salt_2027'; // 密碼加鹽字串
    // 管理後台獨立存取密碼（可透過 Cloudflare Secrets 的 ADMIN_SHELL_PASS 覆蓋）
    const ADMIN_SHELL_PASS = env.ADMIN_SHELL_PASS || 'shell1234';

    // 使用 Web Crypto API 進行 SHA-256 密碼雜湊
    const hashPassword = async (plainText) => {
      const encoder = new TextEncoder();
      const data = encoder.encode(`${PASSWORD_SALT}:${plainText}`);
      const hashBuffer = await crypto.subtle.digest('SHA-256', data);
      const hashArray = Array.from(new Uint8Array(hashBuffer));
      return 'sha256$' + hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
    };

    // 驗證密碼（同時支援雜湊密碼與舊資料表中的明文密碼）
    const verifyPassword = async (inputPassword, storedPassword) => {
      if (!storedPassword) return false;
      if (storedPassword.startsWith('sha256$')) {
        const hashedInput = await hashPassword(inputPassword);
        return hashedInput === storedPassword;
      }
      return inputPassword === storedPassword;
    };

    // Cookie 讀取：登入會員狀態 & 後台 Shell Password 解鎖狀態
    const cookieHeader = request.headers.get('Cookie') || '';
    const userMatch = cookieHeader.match(/session_user=([^;]+)/);
    let currentUser = null;
    if (userMatch) {
      try {
        currentUser = JSON.parse(decodeURIComponent(userMatch[1]));
      } catch (e) {}
    }
    const adminUnlocked = cookieHeader.includes('admin_shell_unlocked=1');
// 暫存 SQL 查詢器狀態
    let sqlQueryText = 'SELECT * FROM student ORDER BY id DESC;';
    let sqlResultRows = null;
    let sqlResultCols = [];
    let sqlErrorMsg = '';
    
    const escapeHtml = (str) => {
      if (str === null || str === undefined) return '';
      return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    };

    // ==========================================
    // 1. 處理所有表單 POST 動作
    // ==========================================
    if (request.method === 'POST') {
      const formData = await request.formData();
      const action = formData.get('action');

      try {
        // 驗證管理後台 Shell Password
        if (action === 'unlock_admin') {
          const shellPass = (formData.get('shell_password') || '').trim();
          if (shellPass === ADMIN_SHELL_PASS) {
            return new Response(null, {
              status: 302,
              headers: {
                'Location': `${url.origin}/?view=admin`,
                'Set-Cookie': 'admin_shell_unlocked=1; Path=/; HttpOnly; Max-Age=3600'
              }
            });
          } else {
            return new Response('<script>alert("Shell Password 錯誤，無法進入管理後台！");history.back();</script>', {
              headers: { 'Content-Type': 'text/html; charset=utf-8' }
            });
          }
        }
// 新增主機連線資訊 (cPanel / FTP / MySQL / Your URL)
        if (action === 'add_hosting' && adminUnlocked) {
          const label = (formData.get('label') || '預設主機').trim();
          const cpanelUrl = (formData.get('cpanel_url') || '').trim();
          const ftpServer = (formData.get('ftp_server') || '').trim();
          const mysqlDatabase = (formData.get('mysql_database') || '').trim();
          const yourUrl = (formData.get('your_url') || '').trim();

          await env.DB.prepare(
            'INSERT INTO hosting_info (label, cpanel_url, ftp_server, mysql_database, your_url) VALUES (?, ?, ?, ?, ?)'
          ).bind(label, cpanelUrl, ftpServer, mysqlDatabase, yourUrl).run();
          return Response.redirect(`${url.origin}/?view=admin`, 302);
        }

        // 刪除主機連線資訊
        if (action === 'delete_hosting' && adminUnlocked) {
          const id = Number(formData.get('id') || 0);
          if (id > 0) {
            await env.DB.prepare('DELETE FROM hosting_info WHERE id = ?').bind(id).run();
          }
          return Response.redirect(`${url.origin}/?view=admin`, 302);
        }
// 執行簡易 SQL 查詢（僅限已解鎖後台且僅允許 SELECT 語法）
        if (action === 'run_sql' && adminUnlocked) {
          sqlQueryText = (formData.get('sql_query') || '').trim();
          const upperSql = sqlQueryText.toUpperCase();
          if (!upperSql.startsWith('SELECT')) {
            sqlErrorMsg = '基於安全考量，此查詢器僅允許執行 SELECT 開頭的查詢語法。';
          } else {
            const res = await env.DB.prepare(sqlQueryText).all();
            sqlResultRows = res.results || [];
            sqlResultCols = sqlResultRows.length > 0 ? Object.keys(sqlResultRows[0]) : [];
          }
        }
        // 鎖定管理後台
        if (action === 'lock_admin') {
          return new Response(null, {
            status: 302,
            headers: {
              'Location': `${url.origin}/?view=front`,
              'Set-Cookie': 'admin_shell_unlocked=; Path=/; Max-Age=0'
            }
          });
        }

        // 會員登入（使用 SHA-256 verifyPassword 驗證）
        if (action === 'login') {
          const username = (formData.get('username') || '').trim();
          const password = (formData.get('password') || '').trim();
          const user = await env.DB.prepare(
            'SELECT id, username, role, password FROM users WHERE username = ?'
          ).bind(username).first();

          if (user && await verifyPassword(password, user.password)) {
            const safeUser = { id: user.id, username: user.username, role: user.role };
            return new Response(null, {
              status: 302,
              headers: {
                'Location': `${url.origin}/?view=front`,
                'Set-Cookie': `session_user=${encodeURIComponent(JSON.stringify(safeUser))}; Path=/; HttpOnly; Max-Age=86400`
              }
            });
          } else {
            return new Response('<script>alert("帳號或密碼錯誤！");history.back();</script>', {
              headers: { 'Content-Type': 'text/html; charset=utf-8' }
            });
          }
        }

        // 快速註冊（將密碼雜湊加密後存入 D1）
        if (action === 'register') {
          const username = (formData.get('username') || '').trim();
          const password = (formData.get('password') || '').trim();
          const email = (formData.get('email') || '').trim();
          if (username && password) {
            const hashedPassword = await hashPassword(password);
            const res = await env.DB.prepare(
              'INSERT INTO users (username, password, role, email) VALUES (?, ?, ?, ?)'
            ).bind(username, hashedPassword, 'user', email || null).run();
            const newUser = { id: res.meta.last_row_id, username, role: 'user' };
            return new Response(null, {
              status: 302,
              headers: {
                'Location': `${url.origin}/?view=front`,
                'Set-Cookie': `session_user=${encodeURIComponent(JSON.stringify(newUser))}; Path=/; HttpOnly; Max-Age=86400`
              }
            });
          }
        }

        // 登出（同時清除後台解鎖狀態）
        if (action === 'logout') {
          return new Response(null, {
            status: 302,
            headers: [
              ['Location', `${url.origin}/?view=front`],
              ['Set-Cookie', 'session_user=; Path=/; Max-Age=0'],
              ['Set-Cookie', 'admin_shell_unlocked=; Path=/; Max-Age=0']
            ]
          });
        }

        // 新增學生資料 (student)
        if (action === 'add_student') {
          const studentId = (formData.get('student_id') || '').trim();
          const name = (formData.get('name') || '').trim();
          const gender = (formData.get('gender') || '男').trim();
          const email = (formData.get('email') || '').trim();
          if (studentId && name) {
            await env.DB.prepare(
              'INSERT INTO student (student_id, name, gender, email) VALUES (?, ?, ?, ?)'
            ).bind(studentId, name, gender, email || null).run();
          }
          return Response.redirect(`${url.origin}/?view=student`, 302);
        }

        // 刪除學生資料
        if (action === 'delete_student') {
          const id = Number(formData.get('id') || 0);
          if (id > 0) {
            await env.DB.prepare('DELETE FROM student WHERE id = ?').bind(id).run();
          }
          return Response.redirect(`${url.origin}/?view=student`, 302);
        }

        // 發表新留言
        if (action === 'add_message' && currentUser) {
          const catId = Number(formData.get('category_id') || 1);
          const content = (formData.get('content') || '').trim();
          if (content) {
            await env.DB.prepare(
              'INSERT INTO messages (user_id, category_id, content) VALUES (?, ?, ?)'
            ).bind(currentUser.id, catId, content).run();
          }
          return Response.redirect(`${url.origin}/?view=front`, 302);
        }

        // 按讚
        if (action === 'like_message' && currentUser) {
          const msgId = Number(formData.get('message_id') || 0);
          if (msgId > 0) {
            await env.DB.prepare('UPDATE messages SET likes = likes + 1 WHERE id = ?').bind(msgId).run();
          }
          return Response.redirect(`${url.origin}/?view=front`, 302);
        }

        // 後台新增分類（需先通過 Shell Password）
        if (action === 'add_category' && adminUnlocked) {
          const catName = (formData.get('category_name') || '').trim();
          if (catName) {
            await env.DB.prepare('INSERT INTO categories (category_name) VALUES (?)').bind(catName).run();
          }
          return Response.redirect(`${url.origin}/?view=admin`, 302);
        }

        // 後台刪除留言（需先通過 Shell Password）
        if (action === 'delete_message' && adminUnlocked) {
          const id = Number(formData.get('id') || 0);
          if (id > 0) {
            await env.DB.prepare('DELETE FROM messages WHERE id = ?').bind(id).run();
          }
          return Response.redirect(`${url.origin}/?view=admin`, 302);
        }

      } catch (err) {
        return new Response(`
          <div style="font-family:sans-serif;max-width:480px;margin:40px auto;padding:20px;background:#fee2e2;color:#991b1b;border-radius:8px;">
            <h3>⚠️ 操作失敗</h3>
            <p>${escapeHtml(err.message)}</p>
            <a href="/?view=${escapeHtml(view)}">返回上一頁</a>
          </div>`, { status: 400, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
      }
    }

    // ==========================================
    // 2. 從雲端 D1 撈取所有資料表
    // ==========================================
    const { results: students } = await env.DB.prepare('SELECT * FROM student ORDER BY id DESC').all();
    const { results: categories } = await env.DB.prepare('SELECT * FROM categories ORDER BY id ASC').all();
    const { results: allUsers } = await env.DB.prepare('SELECT id, username, role, email FROM users ORDER BY id ASC').all();
    const { results: hostings } = await env.DB.prepare('SELECT * FROM hosting_info ORDER BY id DESC').all();

    let msgSql = `
      SELECT m.*, u.username, c.category_name 
      FROM messages m 
      LEFT JOIN users u ON m.user_id = u.id 
      LEFT JOIN categories c ON m.category_id = c.id
    `;
    let msgStmt;
    if (filterCat > 0) {
      msgSql += ' WHERE m.category_id = ? ORDER BY m.id DESC';
      msgStmt = env.DB.prepare(msgSql).bind(filterCat);
    } else {
      msgSql += ' ORDER BY m.id DESC';
      msgStmt = env.DB.prepare(msgSql);
    }
    const { results: messages } = await msgStmt.all();

    // ==========================================
    // 3. 輸出完整整合畫面
    // ==========================================
    const html = `<!DOCTYPE html>
<html lang="zh-Hant">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>my_website 雲端留言板與學生系統</title>
  <style>
    * { box-sizing: border-box; font-family: "Microsoft JhengHei", system-ui, sans-serif; }
    body { margin: 0; background: #f3f6fb; color: #1e293b; }
    .navbar { background: #1e293b; color: #fff; padding: 14px 24px; display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 10px; }
    .navbar h1 { margin: 0; font-size: 18px; }
    .nav-links { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
    .btn { padding: 7px 14px; border-radius: 6px; border: none; cursor: pointer; font-size: 14px; text-decoration: none; font-weight: 600; display: inline-block; }
    .btn-primary { background: #2563eb; color: #fff; }
    .btn-warning { background: #f59e0b; color: #fff; }
    .btn-outline { background: transparent; border: 1px solid #64748b; color: #e2e8f0; }
    .btn-danger { background: #dc2626; color: #fff; padding: 4px 10px; font-size: 13px; }
    .container { max-width: 1080px; margin: 24px auto; padding: 0 16px; }
    .grid { display: grid; grid-template-columns: 300px 1fr; gap: 20px; }
    @media (max-width: 768px) { .grid { grid-template-columns: 1fr; } }
    .card { background: #fff; border-radius: 10px; padding: 20px; box-shadow: 0 2px 8px rgba(0,0,0,0.06); margin-bottom: 18px; }
    .card h3 { margin-top: 0; font-size: 16px; border-bottom: 1px solid #e2e8f0; padding-bottom: 10px; }
    label { display: block; font-size: 13px; font-weight: 600; margin-bottom: 4px; }
    input, select, textarea { width: 100%; padding: 9px 11px; margin-bottom: 12px; border: 1px solid #cbd5e1; border-radius: 6px; font-size: 14px; }
    .pw-wrap { position: relative; }
    .pw-wrap input { padding-right: 40px; }
    .pw-toggle { position: absolute; right: 8px; top: 7px; background: none; border: none; cursor: pointer; font-size: 16px; color: #64748b; }
    .cat-item { display: block; padding: 8px 12px; border-radius: 6px; text-decoration: none; color: #334155; margin-bottom: 4px; font-weight: 500; }
    .cat-item.active { background: #eff6ff; color: #2563eb; font-weight: 700; }
    .tag { background: #e0e7ff; color: #3730a3; padding: 2px 8px; border-radius: 99px; font-size: 12px; margin-left: 6px; }
    table { width: 100%; border-collapse: collapse; font-size: 14px; }
    th, td { padding: 9px 10px; border-bottom: 1px solid #e2e8f0; text-align: left; }
    th { background: #f8fafc; }
    .stats-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 14px; margin-bottom: 20px; }
    .stat-card { background: #fff; padding: 16px; border-radius: 10px; box-shadow: 0 2px 6px rgba(0,0,0,0.05); }
    .stat-card .num { font-size: 26px; font-weight: 700; color: #2563eb; margin-top: 6px; }
  </style>
</head>
<body>
  <div class="navbar">
    <h1>💬 my_website 雲端留言板與學生系統（D1 + Shell Password）</h1>
    <div class="nav-links">
      <a class="btn ${view === 'front' ? 'btn-primary' : 'btn-outline'}" href="?view=front">🌐 前台首頁</a>
      <a class="btn ${view === 'student' ? 'btn-primary' : 'btn-outline'}" href="?view=student">🎓 學生資料登錄</a>
      <a class="btn ${view === 'admin' ? 'btn-warning' : 'btn-outline'}" href="?view=admin">🔐 管理後台</a>
      ${currentUser ? `
        <span style="font-size:13px;color:#cbd5e1;margin-left:6px;">👤 ${escapeHtml(currentUser.username)}</span>
        <form method="POST" style="margin:0;display:inline;">
          <input type="hidden" name="action" value="logout">
          <button class="btn btn-outline" type="submit" style="padding:5px 10px;font-size:13px;">登出</button>
        </form>
      ` : ''}
    </div>
  </div>

  <div class="container">
    ${view === 'student' ? `
      <div class="grid">
        <div class="card">
          <h3>🎓 新增學生資料 (student)</h3>
          <form method="POST">
            <input type="hidden" name="action" value="add_student">
            <label>學號（必填、不可重複）</label>
            <input type="text" name="student_id" placeholder="例如：S113001" required>
            <label>學生姓名（必填）</label>
            <input type="text" name="name" placeholder="例如：王小明" required>
            <label>性別</label>
            <select name="gender">
              <option value="男">男</option>
              <option value="女">女</option>
              <option value="其他">其他</option>
            </select>
            <label>電子信箱（選填）</label>
            <input type="email" name="email" placeholder="例如：student@example.com">
            <button class="btn btn-primary" style="width:100%;" type="submit">寫入雲端 D1 資料庫</button>
          </form>
        </div>

        <div class="card">
          <h3>📋 雲端 student 資料表即時列表（共 ${students.length} 筆）</h3>
          <table>
            <tr><th>ID</th><th>學號</th><th>姓名</th><th>性別</th><th>Email</th><th>操作</th></tr>
            ${students.length === 0 ? '<tr><td colspan="6" style="text-align:center;color:#64748b;">目前尚無學生資料，請從左側表單輸入</td></tr>' :
              students.map(s => `
                <tr>
                  <td>${s.id}</td>
                  <td><strong>${escapeHtml(s.student_id)}</strong></td>
                  <td>${escapeHtml(s.name)}</td>
                  <td>${escapeHtml(s.gender)}</td>
                  <td>${escapeHtml(s.email || '-')}</td>
                  <td>
                    <form method="POST" style="margin:0;" onsubmit="return confirm('確定刪除此筆學生資料？');">
                      <input type="hidden" name="action" value="delete_student">
                      <input type="hidden" name="id" value="${s.id}">
                      <button class="btn btn-danger" type="submit">刪除</button>
                    </form>
                  </td>
                </tr>
              `).join('')
            }
          </table>
        </div>
      </div>

    ` : view === 'admin' ? `
      ${!adminUnlocked ? `
        <div class="card" style="max-width:420px;margin:40px auto;">
          <h3>🔐 管理後台 Shell Password 驗證</h3>
          <p style="font-size:13px;color:#64748b;margin-bottom:14px;">進入管理後台前，請輸入獨立的 Shell Password（預設測試密碼：<code>shell1234</code>）。</p>
          <form method="POST">
            <input type="hidden" name="action" value="unlock_admin">
            <div class="pw-wrap">
              <input id="shell_pw" type="password" name="shell_password" placeholder="請輸入 Shell Password" required>
              <button type="button" class="pw-toggle" onclick="togglePw('shell_pw')">👁️</button>
            </div>
            <button class="btn btn-warning" style="width:100%;" type="submit">解鎖管理後台</button>
          </form>
        </div>
      ` : `
        <div style="display:flex;justify-content:flex-end;margin-bottom:12px;">
          <form method="POST" style="margin:0;">
            <input type="hidden" name="action" value="lock_admin">
            <button class="btn btn-danger" type="submit">🔒 鎖定後台</button>
          </form>
        </div>
        <div class="stats-grid">
          <div class="stat-card"><div>users 會員表</div><div class="num">${allUsers.length}</div></div>
          <div class="stat-card"><div>categories 分類表</div><div class="num">${categories.length}</div></div>
          <div class="stat-card"><div>messages 留言表</div><div class="num">${messages.length}</div></div>
          <div class="stat-card"><div>student 學生表</div><div class="num">${students.length}</div></div>
        </div>

        <div class="grid">
          <div class="card">
            <h3>➕ 新增文章分類</h3>
            <form method="POST">
              <input type="hidden" name="action" value="add_category">
              <input type="text" name="category_name" placeholder="輸入新分類名稱..." required>
              <button class="btn btn-primary" style="width:100%;" type="submit">新增分類</button>
            </form>
          </div>
          <div class="card">
            <h3>🗂️ 留言管理列表</h3>
            <table>
              <tr><th>ID</th><th>作者</th><th>分類</th><th>內容</th><th>操作</th></tr>
              ${messages.map(m => `
                <tr>
                  <td>${m.id}</td>
                  <td>${escapeHtml(m.username || 'admin')}</td>
                  <td>${escapeHtml(m.category_name || '-')}</td>
                  <td>${escapeHtml(m.content)}</td>
                  <td>
                    <form method="POST" style="margin:0;">
                      <input type="hidden" name="action" value="delete_message">
                      <input type="hidden" name="id" value="${m.id}">
                      <button class="btn btn-danger" type="submit">刪除</button>
                    </form>
                  </td>
                </tr>
              `).join('')}
            </table>
          </div>
        </div>
        <div class="grid" style="margin-top:20px;">
          <div class="card">
            <h3>🖥️ 新增主機與資料庫資訊</h3>
            <form method="POST">
              <input type="hidden" name="action" value="add_hosting">
              <label>名稱備註</label>
              <input type="text" name="label" placeholder="例如：InfinityFree / 課程主機" required>
              <label>cPanel URL</label>
              <input type="url" name="cpanel_url" placeholder="https://cpanel.example.com">
              <label>FTP Server</label>
              <input type="text" name="ftp_server" placeholder="ftpupload.net">
              <label>MySQL Database</label>
              <input type="text" name="mysql_database" placeholder="例如：if0_xxxxxxx_myweb">
              <label>Your URL</label>
              <input type="url" name="your_url" placeholder="https://your-site.example.com">
              <button class="btn btn-primary" style="width:100%;" type="submit">儲存主機資訊至 D1</button>
            </form>
          </div>

          <div class="card">
            <h3>📋 主機連線資訊列表（共 ${hostings.length} 筆）</h3>
            <table>
              <tr>
                <th>名稱</th>
                <th>cPanel URL</th>
                <th>FTP Server</th>
                <th>MySQL Database</th>
                <th>Your URL</th>
                <th>操作</th>
              </tr>
              ${hostings.length === 0 ? '<tr><td colspan="6" style="text-align:center;color:#64748b;">尚無紀錄，請從左側表單新增</td></tr>' :
                hostings.map(h => `
                  <tr>
                    <td><strong>${escapeHtml(h.label)}</strong></td>
                    <td>${h.cpanel_url ? `<a href="${escapeHtml(h.cpanel_url)}" target="_blank">開啟</a>` : '-'}</td>
                    <td><code>${escapeHtml(h.ftp_server || '-')}</code></td>
                    <td><code>${escapeHtml(h.mysql_database || '-')}</code></td>
                    <td>${h.your_url ? `<a href="${escapeHtml(h.your_url)}" target="_blank">開啟</a>` : '-'}</td>
                    <td>
                      <form method="POST" style="margin:0;">
                        <input type="hidden" name="action" value="delete_hosting">
                        <input type="hidden" name="id" value="${h.id}">
                        <button class="btn btn-danger" type="submit">刪除</button>
                      </form>
                    </td>
                  </tr>
                `).join('')
              }
            </table>
          </div>
        </div>
        <div class="card" style="margin-top:20px;">
          <h3>🔍 簡易 SQL 查詢器（僅限 SELECT 唯讀查詢）</h3>
          <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:10px;">
            <button type="button" class="btn btn-outline" style="color:#1e293b;border-color:#cbd5e1;font-size:12px;" onclick="setSql('SELECT * FROM student ORDER BY id DESC;')">查學生</button>
            <button type="button" class="btn btn-outline" style="color:#1e293b;border-color:#cbd5e1;font-size:12px;" onclick="setSql('SELECT id, username, role, email FROM users;')">查會員</button>
            <button type="button" class="btn btn-outline" style="color:#1e293b;border-color:#cbd5e1;font-size:12px;" onclick="setSql('SELECT * FROM hosting_info ORDER BY id DESC;')">查主機資訊</button>
            <button type="button" class="btn btn-outline" style="color:#1e293b;border-color:#cbd5e1;font-size:12px;" onclick="setSql('SELECT m.id, u.username, c.category_name, m.content FROM messages m LEFT JOIN users u ON m.user_id = u.id LEFT JOIN categories c ON m.category_id = c.id ORDER BY m.id DESC;')">JOIN 查留言</button>
          </div>
          <form method="POST" action="?view=admin">
            <input type="hidden" name="action" value="run_sql">
            <textarea id="sql_query_box" name="sql_query" rows="3" style="font-family:monospace;" placeholder="請輸入 SELECT 查詢語法..." required>${escapeHtml(sqlQueryText)}</textarea>
            <button class="btn btn-primary" type="submit">▶️ 執行查詢</button>
          </form>

          ${sqlErrorMsg ? `
            <div style="margin-top:12px;padding:10px;background:#fee2e2;color:#991b1b;border-radius:6px;font-size:13px;">
              ⚠️ ${escapeHtml(sqlErrorMsg)}
            </div>
          ` : ''}

          ${sqlResultRows !== null ? `
            <div style="margin-top:14px;overflow-x:auto;">
              <div style="font-size:13px;color:#475569;margin-bottom:6px;">查詢結果：共 <strong>${sqlResultRows.length}</strong> 筆</div>
              ${sqlResultRows.length === 0 ? '<p style="color:#64748b;font-size:14px;">查無符合條件的資料。</p>' : `
                <table>
                  <tr>
                    ${sqlResultCols.map(col => `<th>${escapeHtml(col)}</th>`).join('')}
                  </tr>
                  ${sqlResultRows.map(row => `
                    <tr>
                      ${sqlResultCols.map(col => `<td>${escapeHtml(row[col] === null ? 'NULL' : row[col])}</td>`).join('')}
                    </tr>
                  `).join('')}
                </table>
              `}
            </div>
          ` : ''}
        </div>
      `}

    ` : `
      <div class="grid">
        <div>
          ${!currentUser ? `
            <div class="card">
              <h3>🔑 會員登入</h3>
              <form method="POST">
                <input type="hidden" name="action" value="login">
                <input type="text" name="username" placeholder="帳號（測試：admin 或 小華）" required>
                <div class="pw-wrap">
                  <input id="login_pw" type="password" name="password" placeholder="密碼（admin123 或 user123）" required>
                  <button type="button" class="pw-toggle" onclick="togglePw('login_pw')">👁️</button>
                </div>
                <button class="btn btn-primary" style="width:100%;" type="submit">登入</button>
              </form>
            </div>
            <div class="card">
              <h3>✨ 快速註冊（SHA-256 加密儲存）</h3>
              <form method="POST">
                <input type="hidden" name="action" value="register">
                <input type="text" name="username" placeholder="新帳號名稱" required>
                <div class="pw-wrap">
                  <input id="reg_pw" type="password" name="password" placeholder="設定密碼" required>
                  <button type="button" class="pw-toggle" onclick="togglePw('reg_pw')">👁️</button>
                </div>
                <input type="email" name="email" placeholder="Email（選填）">
                <button class="btn btn-warning" style="width:100%;" type="submit">註冊會員</button>
              </form>
            </div>
          ` : `
            <div class="card">
              <h3>👋 歡迎回來，${escapeHtml(currentUser.username)}</h3>
              <p style="font-size:13px;color:#64748b;">您已登入系統，現在可以直接在右側發表新留言或按讚，也可以切換至上方「🎓 學生資料登錄」管理學生資料。</p>
            </div>
          `}

          <div class="card">
            <h3>📌 文章分類篩選</h3>
            <a class="cat-item ${filterCat === 0 ? 'active' : ''}" href="?view=front">全部留言</a>
            ${categories.map(c => `
              <a class="cat-item ${filterCat === c.id ? 'active' : ''}" href="?view=front&cat=${c.id}">${escapeHtml(c.category_name)}</a>
            `).join('')}
          </div>
        </div>

        <div>
          ${currentUser ? `
            <div class="card">
              <h3>✍️ 發表新留言</h3>
              <form method="POST">
                <input type="hidden" name="action" value="add_message">
                <select name="category_id">
                  ${categories.map(c => `<option value="${c.id}">${escapeHtml(c.category_name)}</option>`).join('')}
                </select>
                <textarea name="content" rows="3" placeholder="輸入您想發表的內容..." required></textarea>
                <button class="btn btn-primary" type="submit">送出留言至雲端</button>
              </form>
            </div>
          ` : ''}

          ${messages.length === 0 ? '<div class="card" style="text-align:center;color:#64748b;">目前尚無留言</div>' :
            messages.map(m => `
              <div class="card">
                <div style="font-size:13px;color:#64748b;margin-bottom:8px;">
                  <strong>👤 ${escapeHtml(m.username || 'admin')}</strong>
                  <span class="tag">${escapeHtml(m.category_name || '一般討論')}</span>
                  <span style="float:right;">${escapeHtml(m.created_at)}</span>
                </div>
                <div style="font-size:15px;margin-bottom:10px;">${escapeHtml(m.content)}</div>
                <div>
                  ${currentUser ? `
                    <form method="POST" style="display:inline;">
                      <input type="hidden" name="action" value="like_message">
                      <input type="hidden" name="message_id" value="${m.id}">
                      <button type="submit" style="background:none;border:none;color:#2563eb;cursor:pointer;padding:0;font-size:13px;font-weight:600;">👍 ${m.likes || 0} 個讚</button>
                    </form>
                  ` : `<span style="font-size:13px;color:#64748b;">👍 ${m.likes || 0} 個讚（登入後可按讚與發文）</span>`}
                </div>
              </div>
            `).join('')
          }
        </div>
      </div>
    `}
  </div>

  <script>
    function togglePw(id) {
      const el = document.getElementById(id);
      if (el) el.type = el.type === 'password' ? 'text' : 'password';
    }
   function setSql(q) {
      const box = document.getElementById('sql_query_box');
      if (box) box.value = q;
    } 
  </script>
</body>
</html>`;

    return new Response(html, {
      headers: { 'Content-Type': 'text/html; charset=utf-8' }
    });
  }
};
