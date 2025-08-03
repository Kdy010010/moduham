// index.js – Auth, Admin ban, Guest Read-Only, Author Profile, Follow,
// Notifications, Realtime DM (chat UI embedded in user profile)

const express = require('express');
const bodyParser = require('body-parser');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const sanitizeHtml = require('sanitize-html');
const session = require('express-session');
const bcrypt = require('bcryptjs');

// --- express + http + socket.io ---
const app = express();
const http = require('http').createServer(app);
const { Server } = require('socket.io');
const io = new Server(http);

// ---------- Paths ----------
const rootDir = __dirname;
const publicDir = path.join(rootDir, 'public');
const uploadsDir = path.join(publicDir, 'uploads');
const dataDir = path.join(rootDir, 'data');

const usersFile = path.join(dataDir, 'users.json');
const bansFile = path.join(dataDir, 'bans.json');
const dmsFile = path.join(dataDir, 'dms.json');
const followsFile = path.join(dataDir, 'follows.json');
const notiFile = path.join(dataDir, 'notifications.json');

function ensureDir(p){ if(!fs.existsSync(p)) fs.mkdirSync(p, {recursive:true}); }
ensureDir(publicDir); ensureDir(uploadsDir); ensureDir(dataDir);

function loadJSON(file, fallback=[]){
  try{
    if(!fs.existsSync(file)) return fallback;
    const raw = fs.readFileSync(file,'utf8');
    return raw ? JSON.parse(raw) : fallback;
  }catch{ return fallback; }
}
function saveJSON(file, data){ fs.writeFileSync(file, JSON.stringify(data,null,2)); }

// Boards
function boardFile(board){ return path.join(dataDir, `${board}.json`); }
function loadPosts(board){ return loadJSON(boardFile(board), []); }
function savePosts(board, posts){ saveJSON(boardFile(board), posts); }
function listBoards(){
  const files = fs.readdirSync(dataDir).filter(f => f.endsWith('.json'));
  const skip = new Set(['users','bans','dms','follows','notifications']);
  return files.map(f=>f.replace(/\.json$/,'')).filter(n=>!skip.has(n));
}

// ---------- Upload ----------
const storage = multer.diskStorage({
  destination: (req,file,cb)=>cb(null, uploadsDir),
  filename: (req,file,cb)=>cb(null, `${Date.now()}_${Math.random().toString(36).slice(2)}_${file.originalname}`)
});
const upload = multer({ storage });

// ---------- App/View ----------
app.use(bodyParser.urlencoded({extended:true}));
app.use('/uploads', express.static(uploadsDir));
app.use(express.static(publicDir));
app.set('view engine','ejs');

// ---------- Session/Auth ----------
app.use(session({
  secret: process.env.SESSION_SECRET || 'change-me',
  resave:false,
  saveUninitialized:false,
  cookie:{ httpOnly:true, maxAge: 1000*60*60*24 }
}));

app.use((req,res,next)=>{
  const users = loadJSON(usersFile, []);
  const me = users.find(u => u.username === req.session.username) || null;
  req.user = me;
  res.locals.user = me; // EJS에서 접근 가능
  next();
});

const requireLogin = (req,res,next)=>{ if(!req.user) return res.status(401).send('로그인이 필요합니다.'); next(); };
const requireAdmin = (req,res,next)=>{ if(!req.user || req.user.role!=='admin') return res.status(403).send('관리자 전용'); next(); };
const requireNotBanned = (req,res,next)=>{
  const bans = loadJSON(bansFile, []);
  if(req.user && bans.includes(req.user.username)) return res.status(403).send('밴된 사용자입니다.');
  next();
};

// ---------- Sanitize ----------
function cleanHtml(html){
  return sanitizeHtml(html || '', {
    allowedTags: sanitizeHtml.defaults.allowedTags.concat(['img']),
    allowedAttributes:{
      a:['href','name','target','rel'],
      img:['src','alt'],
      '*':['style']
    },
    allowedSchemes:['http','https','data','mailto']
  });
}

// ---------- Notifications helpers ----------
function pushNoti(toUsername, type, payload){
  if(!toUsername) return;
  const notis = loadJSON(notiFile, []);
  notis.push({
    id: Date.now() + Math.random(),
    to: toUsername,
    type,                   // 'comment' | 'like' | 'dislike' | 'dm' | 'follow'
    payload,                // e.g., { board, postId, from, message }
    read: false,
    createdAt: new Date().toISOString()
  });
  saveJSON(notiFile, notis);
}
function getNotis(username){
  const notis = loadJSON(notiFile, []);
  return notis.filter(n => n.to === username).sort((a,b)=>new Date(b.createdAt)-new Date(a.createdAt));
}
function markAllRead(username){
  const notis = loadJSON(notiFile, []);
  let changed = false;
  notis.forEach(n => { if(n.to===username && !n.read){ n.read=true; changed=true; } });
  if(changed) saveJSON(notiFile, notis);
}

// ---------- Realtime presence & chat ----------
const online = new Map(); // username -> Set<socketId>
function addOnline(username, sid){
  if(!username) return;
  if(!online.has(username)) online.set(username, new Set());
  online.get(username).add(sid);
}
function removeOnline(username, sid){
  if(!username || !online.has(username)) return;
  const s = online.get(username);
  s.delete(sid);
  if(s.size===0) online.delete(username);
}
function chatRoomId(a,b){ return ['dm', ...[a,b].sort()].join(':'); }

// (옵션) 소켓 연결 전, 클라이언트가 자신 확인용
app.get('/whoami', (req, res) => {
  res.json({ username: req.user ? req.user.username : null });
});

// Socket.IO
io.on('connection', (socket) => {
  const username = socket.handshake.query?.username;
  if (username) addOnline(username, socket.id);

  // 채팅방 참가
  socket.on('chat:join', ({ peer }) => {
    if (!username || !peer) return;
    socket.join(chatRoomId(username, peer));
  });

  // 채팅 전송
  socket.on('chat:send', ({ to, message }) => {
    if (!username) return;
    const text = (message || '').trim();
    if (!to || !text) return;

    // 저장
    const dms = loadJSON(dmsFile, []);
    const dm = {
      id: Date.now()+Math.random(),
      from: username,
      to,
      message: text.slice(0, 5000),
      createdAt: new Date().toISOString()
    };
    dms.push(dm);
    saveJSON(dmsFile, dms);

    // 알림(수신자)
    pushNoti(to, 'dm', { from: username, message: text.slice(0,140) });

    // 룸 브로드캐스트
    io.to(chatRoomId(username, to)).emit('chat:new', dm);
  });

  socket.on('disconnect', () => {
    if (username) removeOnline(username, socket.id);
  });
});

// ---------- Auth routes ----------
app.get('/signup',(req,res)=>{ res.render('signup'); });
app.post('/signup', async (req,res)=>{
  const {username,password,nickname} = req.body;
  if(!username || !password) return res.status(400).send('아이디/비밀번호는 필수입니다.');
  const users = loadJSON(usersFile, []);
  if(users.find(u=>u.username===username)) return res.status(409).send('이미 존재하는 아이디입니다.');
  const hash = await bcrypt.hash(password,10);
  const role = users.length===0 ? 'admin' : 'user'; // 첫 가입자는 관리자
  users.push({ username, password:hash, nickname:nickname||username, bio:'', role });
  saveJSON(usersFile, users);
  res.redirect('/login');
});

app.get('/login',(req,res)=>{ res.render('login'); });
app.post('/login', async (req,res)=>{
  const {username,password} = req.body;
  const users = loadJSON(usersFile, []);
  const found = users.find(u=>u.username===username);
  if(!found) return res.status(401).send('아이디/비밀번호를 확인하세요.');
  const ok = await bcrypt.compare(password, found.password);
  if(!ok) return res.status(401).send('아이디/비밀번호를 확인하세요.');
  const bans = loadJSON(bansFile, []);
  if(bans.includes(found.username)) return res.status(403).send('밴된 사용자입니다.');
  req.session.username = found.username;
  res.redirect('/');
});

app.post('/logout',(req,res)=>{ req.session.destroy(()=>res.redirect('/')); });

// ---------- Profile (private) ----------
app.get('/profile', requireLogin, (req,res)=>{
  const notis = getNotis(req.user.username);
  const dms = loadJSON(dmsFile, [])
    .filter(dm => dm.to===req.user.username || dm.from===req.user.username)
    .sort((a,b)=>new Date(b.createdAt)-new Date(a.createdAt))
    .slice(0,100);

  const follows = loadJSON(followsFile, []);
  const following = follows.filter(f=>f.from===req.user.username).map(f=>f.to);
  const followers = follows.filter(f=>f.to===req.user.username).map(f=>f.from);

  res.render('profile', { me:req.user, notis, dms, following, followers });
});
app.post('/profile', requireLogin, (req,res)=>{
  const users = loadJSON(usersFile, []);
  const me = users.find(u=>u.username===req.user.username);
  if(!me) return res.status(404).send('사용자를 찾을 수 없습니다.');
  me.nickname = req.body.nickname || me.nickname;
  me.bio = typeof req.body.bio === 'string' ? req.body.bio : me.bio;
  saveJSON(usersFile, users);
  res.redirect('/profile');
});
app.post('/notifications/read', requireLogin, (req,res)=>{
  markAllRead(req.user.username);
  res.redirect('/profile');
});

// ---------- Public profile + Follow ----------
function collectUserPosts(username){
  const boards = listBoards();
  const out=[];
  boards.forEach(b=>{
    const posts = loadPosts(b);
    posts.forEach(p=>{
      if(p.author && p.author.username===username){
        out.push({board:b, id:p.id, title:p.title, createdAt:p.createdAt});
      }
    });
  });
  out.sort((a,b)=>new Date(b.createdAt)-new Date(a.createdAt));
  return out;
}

app.get('/user/:username', (req,res)=>{
  const users = loadJSON(usersFile, []);
  const user = users.find(u=>u.username === req.params.username);
  if(!user) return res.status(404).send('존재하지 않는 사용자입니다.');

  const posts = collectUserPosts(user.username);

  const follows = loadJSON(followsFile, []);
  const following = follows.filter(f=>f.from===user.username).map(f=>f.to);
  const followers = follows.filter(f=>f.to===user.username).map(f=>f.from);

  let iFollow = false;
  if(req.user){
    iFollow = follows.some(f=>f.from===req.user.username && f.to===user.username);
  }

  res.render('user_profile', {
    profile:{ username:user.username, nickname:user.nickname||user.username, bio:user.bio||'', role:user.role||'user' },
    posts,
    following, followers, iFollow
  });
});

// 채팅 히스토리 API (프로필 내 채팅 UI에서 사용)
app.get('/api/dm/:username', requireLogin, requireNotBanned, (req, res) => {
  const peer = req.params.username;
  const limit = Math.min(parseInt(req.query.limit || '500', 10), 1000);
  const all = loadJSON(dmsFile, []);
  const thread = all
    .filter(m =>
      (m.from === req.user.username && m.to === peer) ||
      (m.from === peer && m.to === req.user.username)
    )
    .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt))
    .slice(-limit);
  res.json(thread);
});

// (호환용) 기존 DM 폼 전송 라우트 유지
app.post('/dm/:username', requireLogin, requireNotBanned, (req,res)=>{
  const to = req.params.username;
  if(to===req.user.username) return res.status(400).send('자기 자신에게 DM을 보낼 수 없습니다.');
  const users = loadJSON(usersFile, []);
  if(!users.find(u=>u.username===to)) return res.status(404).send('대상을 찾을 수 없습니다.');
  const message = (req.body.message||'').trim();
  if(!message) return res.status(400).send('메시지를 입력하세요.');

  const dms = loadJSON(dmsFile, []);
  const dm = {
    id: Date.now()+Math.random(),
    from: req.user.username,
    to,
    message: message.slice(0, 5000),
    createdAt: new Date().toISOString()
  };
  dms.push(dm);
  saveJSON(dmsFile, dms);
  pushNoti(to, 'dm', { from:req.user.username, message: message.slice(0,140) });

  // 채팅 룸에도 즉시 반영(프로필 채팅 UI 열려 있을 수 있으므로)
  io.to(chatRoomId(req.user.username, to)).emit('chat:new', dm);

  res.redirect(`/user/${encodeURIComponent(to)}`);
});

// 팔로우/언팔
app.post('/follow/:username', requireLogin, requireNotBanned, (req,res)=>{
  const to = req.params.username;
  if(to===req.user.username) return res.status(400).send('자기 자신은 팔로우할 수 없습니다.');
  const users = loadJSON(usersFile, []);
  if(!users.find(u=>u.username===to)) return res.status(404).send('대상을 찾을 수 없습니다.');
  const follows = loadJSON(followsFile, []);
  if(!follows.some(f=>f.from===req.user.username && f.to===to)){
    follows.push({ from:req.user.username, to, createdAt:new Date().toISOString() });
    saveJSON(followsFile, follows);
    pushNoti(to, 'follow', { from:req.user.username });
  }
  res.redirect(`/user/${encodeURIComponent(to)}`);
});
app.post('/unfollow/:username', requireLogin, requireNotBanned, (req,res)=>{
  const to = req.params.username;
  const follows = loadJSON(followsFile, []);
  const after = follows.filter(f=>!(f.from===req.user.username && f.to===to));
  saveJSON(followsFile, after);
  res.redirect(`/user/${encodeURIComponent(to)}`);
});

// ---------- Admin: rules & ban ----------
app.get('/rules',(req,res)=>{
  const users = loadJSON(usersFile, []);
  const admins = users.filter(u=>u.role==='admin').map(u=>u.username);
  const bans = loadJSON(bansFile, []);
  res.render('rules', { admins, bans });
});
app.post('/admin/ban/:username', requireAdmin, (req,res)=>{
  const target = req.params.username;
  const users = loadJSON(usersFile, []);
  if(!users.find(u=>u.username===target)) return res.status(404).send('대상 사용자가 없습니다.');
  const bans = new Set(loadJSON(bansFile, []));
  bans.add(target);
  saveJSON(bansFile, Array.from(bans));
  res.redirect('/rules');
});
app.post('/admin/unban/:username', requireAdmin, (req,res)=>{
  const target = req.params.username;
  const bans = new Set(loadJSON(bansFile, []));
  bans.delete(target);
  saveJSON(bansFile, Array.from(bans));
  res.redirect('/rules');
});

// ---------- Boards ----------
app.get('/',(req,res)=>{
  const boards = listBoards();
  res.render('index', { boards });
});

app.get('/newboard', requireLogin, requireNotBanned, (req,res)=>{ res.render('newboard'); });

app.post('/newboard', requireLogin, requireNotBanned, (req,res)=>{
  const { board } = req.body;
  if(!board || /[\\/:*?"<>|]/.test(board)) return res.status(400).send('잘못된 게시판 이름');
  const file = boardFile(board);
  if(fs.existsSync(file)) return res.status(409).send('이미 존재하는 게시판입니다.');
  saveJSON(file, []);
  res.redirect(`/board/${encodeURIComponent(board)}`);
});

app.get('/board/:board', (req,res)=>{
  const board = req.params.board;
  const posts = loadPosts(board).sort((a,b)=>new Date(b.createdAt)-new Date(a.createdAt));
  res.render('board', { board, posts });
});

app.get('/board/:board/new', requireLogin, requireNotBanned, (req,res)=>{
  const board = req.params.board;
  res.render('new', { board });
});

app.post('/board/:board/posts', requireLogin, requireNotBanned, upload.single('file'), (req,res)=>{
  const board = req.params.board;
  const posts = loadPosts(board);
  const sanitizedContent = cleanHtml(req.body.content);

  const newPost = {
    id: Date.now(),
    title: (req.body.title||'').toString().slice(0,200),
    content: sanitizedContent,
    file: req.file ? `/uploads/${req.file.filename}` : null,
    createdAt: new Date().toISOString(),
    comments: [],
    likes: 0,
    dislikes: 0,
    author: req.user ? { username:req.user.username, nickname:req.user.nickname||req.user.username } : null
  };

  posts.push(newPost);
  savePosts(board, posts);
  res.redirect(`/board/${encodeURIComponent(board)}/post/${newPost.id}`);
});

app.get('/board/:board/post/:postId', (req,res)=>{
  const board = req.params.board;
  const postId = parseInt(req.params.postId,10);
  const posts = loadPosts(board);
  const post = posts.find(p=>p.id===postId);
  if(!post) return res.status(404).send('글을 찾을 수 없습니다.');
  res.render('post', { board, post });
});

app.post('/board/:board/post/:postId/comment', requireLogin, requireNotBanned, (req,res)=>{
  const board = req.params.board;
  const postId = parseInt(req.params.postId,10);
  const posts = loadPosts(board);
  const post = posts.find(p=>p.id===postId);
  if(!post) return res.status(404).send('글을 찾을 수 없습니다.');

  const content = cleanHtml(req.body.comment);
  if(!content.trim()) return res.status(400).send('댓글 내용이 비어 있습니다.');

  const comment = {
    id: Date.now(),
    content,
    createdAt: new Date().toISOString(),
    author: req.user ? { username:req.user.username, nickname:req.user.nickname||req.user.username } : null
  };
  post.comments.push(comment);
  savePosts(board, posts);

  if(post.author && post.author.username && post.author.username !== req.user.username){
    pushNoti(post.author.username, 'comment', { board, postId, from:req.user.username });
  }

  res.redirect(`/board/${encodeURIComponent(board)}/post/${postId}`);
});

app.post('/board/:board/post/:postId/like', requireLogin, requireNotBanned, (req,res)=>{
  const board = req.params.board;
  const postId = parseInt(req.params.postId,10);
  const posts = loadPosts(board);
  const post = posts.find(p=>p.id===postId);
  if(!post) return res.status(404).send('글을 찾을 수 없습니다.');
  post.likes = (post.likes||0)+1;
  savePosts(board, posts);

  if(post.author && post.author.username && post.author.username !== req.user.username){
    pushNoti(post.author.username, 'like', { board, postId, from:req.user.username });
  }

  res.redirect(`/board/${encodeURIComponent(board)}/post/${postId}`);
});

app.post('/board/:board/post/:postId/dislike', requireLogin, requireNotBanned, (req,res)=>{
  const board = req.params.board;
  const postId = parseInt(req.params.postId,10);
  const posts = loadPosts(board);
  const post = posts.find(p=>p.id===postId);
  if(!post) return res.status(404).send('글을 찾을 수 없습니다.');
  post.dislikes = (post.dislikes||0)+1;
  savePosts(board, posts);

  if(post.author && post.author.username && post.author.username !== req.user.username){
    pushNoti(post.author.username, 'dislike', { board, postId, from:req.user.username });
  }

  res.redirect(`/board/${encodeURIComponent(board)}/post/${postId}`);
});

// ---------- Server ----------
const PORT = process.env.PORT || 3000;
http.listen(PORT, ()=>console.log(`Server on http://localhost:${PORT}`));


