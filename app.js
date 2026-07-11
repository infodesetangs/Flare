/* ================================================================
   FLARE 🔥 - Full Social App with Ably Real-Time
   ================================================================ */

// ==================== CONFIG ====================
const ABLY_KEY = 'JviVJA.bz6wjQ:amaKKJL2Ix8INO3Op1zJf1cqmJDq2mhIxMBt3uatkYE';
const REGISTRY_CHANNEL = 'flare:registry';

let ably = null;
let currentUser = null;
let currentChat = null;
let currentChatType = 'dm'; // 'dm' or 'group'
let cameraStream = null;
let facingMode = 'user';
let capturedSnapData = null;
let capturedSnapType = null; // 'image' or 'video'
let selectedGroupMembers = new Set();
let groupPhotoData = null;
let storyViewerInterval = null;
let currentStoryIndex = 0;
let viewingStories = [];
let previousView = 'chats';
let chatChannels = {};

// ==================== STORAGE HELPERS ====================
function getDB(key, def = null) {
    try {
        const raw = localStorage.getItem('flare_' + key);
        if (raw === null) return def;
        return JSON.parse(raw);
    } catch { return def; }
}
function setDB(key, val) { localStorage.setItem('flare_' + key, JSON.stringify(val)); }
function getUsers() { return getDB('users', {}); }
function setUsers(u) { setDB('users', u); }
function getMessages(chatId) { return getDB('msg_' + chatId, []); }
function setMessages(chatId, msgs) { setDB('msg_' + chatId, msgs); }
function getStories() { return getDB('stories', []); }
function setStories(s) { setDB('stories', s); }
function getGroups() { return getDB('groups', {}); }
function setGroups(g) { setDB('groups', g); }
function getFriendRequests() { return getDB('friend_requests', []); }
function setFriendRequests(r) { setDB('friend_requests', r); }
function getLastSync(key) { return getDB('lastsync_' + key, 0); }
function setLastSync(key, ts) {
    if (ts > getLastSync(key)) setDB('lastsync_' + key, ts);
}

// ==================== UTIL ====================
function generateId() {
    return 'm_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 9);
}

async function sha256(text) {
    const enc = new TextEncoder().encode(text);
    const buf = await crypto.subtle.digest('SHA-256', enc);
    return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}

// Ajoute un message uniquement s'il n'existe pas déjà (évite les doublons
// quand un message arrive à la fois en direct et via le rattrapage d'historique)
function addMessageIfNew(chatId, msgData) {
    const msgs = getMessages(chatId);
    if (msgData.id && msgs.some(m => m.id === msgData.id)) return false;
    msgs.push(msgData);
    setMessages(chatId, msgs);
    return true;
}

// Rejoue l'historique d'un channel Ably depuis le dernier point de
// synchronisation connu, puis avance le marqueur. C'est ce qui permet
// de récupérer les messages/notifications reçus pendant qu'on était hors-ligne.
function replayChannelHistory(channel, syncKey, dispatcher) {
    const since = getLastSync(syncKey);
    channel.history({ start: since + 1, direction: 'forwards' }, function (err, page) {
        if (err) { console.error('Ably history error:', err); return; }
        processPage(page);
    });
    function processPage(page) {
        page.items.forEach(msg => {
            dispatcher(msg.name, msg.data);
            if (msg.timestamp) setLastSync(syncKey, msg.timestamp);
        });
        if (page.hasNext()) {
            page.next((err, nextPage) => { if (!err) processPage(nextPage); });
        }
    }
}

// ==================== REGISTRE D'UTILISATEURS PARTAGÉ ====================
// C'est le coeur du correctif : localStorage est propre à chaque appareil,
// donc sans ça, deux utilisateurs sur deux navigateurs différents ne se
// "voient" jamais. On diffuse chaque inscription/mise à jour de profil sur
// un channel Ably global, et chaque client rejoue l'historique de ce
// channel pour reconstruire sa liste d'utilisateurs.
function stripPrivate(userObj) {
    const { friends, ...rest } = userObj;
    return rest;
}

function broadcastRegistry(name, data) {
    if (!ably) { setTimeout(() => broadcastRegistry(name, data), 500); return; }
    ably.channels.get(REGISTRY_CHANNEL).publish(name, data);
}

function mergeUserFromRegistry(data) {
    if (!data || !data.username) return;
    const users = getUsers();
    const existing = users[data.username] || {};
    users[data.username] = { ...existing, ...data, friends: existing.friends || [] };
    setUsers(users);
    if (data.username !== currentUser) {
        loadChatList();
    }
}

function syncRegistry() {
    const ch = ably.channels.get(REGISTRY_CHANNEL);
    ch.subscribe('user_registered', (msg) => mergeUserFromRegistry(msg.data));
    ch.subscribe('user_updated', (msg) => mergeUserFromRegistry(msg.data));
    replayChannelHistory(ch, 'registry', (name, data) => mergeUserFromRegistry(data));
}

// Connexion "anonyme" utilisée uniquement sur l'écran de connexion/inscription,
// pour pouvoir reconnaître les comptes créés sur d'autres appareils avant
// même d'être connecté.
function initAuthSync() {
    if (ably) return;
    ably = new Ably.Realtime({ key: ABLY_KEY, clientId: 'guest_' + Math.random().toString(36).slice(2, 10) });
    ably.connection.once('connected', () => {
        const ch = ably.channels.get(REGISTRY_CHANNEL);
        replayChannelHistory(ch, 'registry', (name, data) => mergeUserFromRegistry(data));
    });
}

// ==================== INIT ====================
function init() {
    const savedUser = getDB('currentUser');
    if (savedUser) {
        currentUser = savedUser;
        showApp();
    } else {
        initAuthSync();
    }
    buildEmojiPicker();
}

// ==================== AUTH ====================
function showLogin() {
    document.getElementById('login-form').style.display = 'flex';
    document.getElementById('register-form').style.display = 'none';
}
function showRegister() {
    document.getElementById('login-form').style.display = 'none';
    document.getElementById('register-form').style.display = 'flex';
}

async function register() {
    const username = document.getElementById('reg-username').value.trim().toLowerCase();
    const display = document.getElementById('reg-display').value.trim();
    const pass = document.getElementById('reg-password').value;
    const pass2 = document.getElementById('reg-password2').value;

    if (!username || !display || !pass) return toast('Remplis tous les champs');
    if (pass !== pass2) return toast('Les mots de passe ne correspondent pas');
    if (username.length < 3) return toast('Nom d\'utilisateur trop court (3 min)');
    if (pass.length < 4) return toast('Mot de passe trop court (4 min)');

    const users = getUsers();
    if (users[username]) return toast('Ce nom d\'utilisateur est déjà pris');

    const passwordHash = await sha256(pass);
    const userObj = {
        username,
        displayName: display,
        password: passwordHash,
        photo: null,
        bio: '',
        friends: [],
        createdAt: Date.now(),
        snapCount: 0,
        viewCount: 0
    };
    users[username] = userObj;
    setUsers(users);

    currentUser = username;
    setDB('currentUser', username);

    // On ferme la connexion "anonyme" pour repartir sur une connexion
    // authentifiée avec notre propre clientId dans showApp()/initAbly()
    if (ably) { ably.close(); ably = null; }

    toast('Bienvenue sur Flare 🔥');
    showApp();

    // On publie le nouveau compte pour que les autres appareils le voient
    broadcastRegistry('user_registered', stripPrivate(userObj));
}

async function login() {
    const username = document.getElementById('login-username').value.trim().toLowerCase();
    const pass = document.getElementById('login-password').value;

    if (!username || !pass) return toast('Remplis tous les champs');

    const users = getUsers();
    if (!users[username]) return toast('Compte introuvable');

    const passwordHash = await sha256(pass);
    if (users[username].password !== passwordHash) return toast('Mot de passe incorrect');

    currentUser = username;
    setDB('currentUser', username);

    if (ably) { ably.close(); ably = null; }

    toast('Content de te revoir 🔥');
    showApp();
}

function logout() {
    if (ably) { ably.close(); ably = null; }
    currentUser = null;
    setDB('currentUser', null);
    chatChannels = {};
    document.getElementById('auth-screen').classList.add('active');
    document.getElementById('app-screen').style.display = 'none';
    initAuthSync();
}

// ==================== APP INIT ====================
function showApp() {
    document.getElementById('auth-screen').classList.remove('active');
    document.getElementById('app-screen').style.display = 'flex';
    initAbly();
    loadProfile();
    loadChatList();
    loadStories();
    loadFriendRequests();
    showView('chats');
}

// ==================== ABLY ====================
function initAbly() {
    if (ably) ably.close();
    ably = new Ably.Realtime({ key: ABLY_KEY, clientId: currentUser });

    ably.connection.once('connected', () => {
        console.log('Flare: Connected to Ably');
        subscribeToChannels();
    });

    ably.connection.on('failed', () => {
        toast('Problème de connexion temps réel');
    });
}

// ---- Handlers d'évènements (utilisés à la fois en direct ET pour le
// rattrapage d'historique, pour ne pas dupliquer la logique) ----
function handlePersonalMessage(data) {
    const isNew = addMessageIfNew(data.chatId, data);
    if (!isNew) return;
    if (currentChat === data.chatId && currentChatType === 'dm') {
        appendMessage(data);
    }
    loadChatList();
    if (document.visibilityState === 'visible' && currentChat !== data.chatId) {
        const unread = getDB('unread_' + data.chatId, 0) + 1;
        setDB('unread_' + data.chatId, unread);
        loadChatList();
    }
}

function handlePersonalSnap(data) {
    const isNew = addMessageIfNew(data.chatId, data);
    if (!isNew) return;
    if (currentChat === data.chatId) {
        appendMessage(data);
    }
    loadChatList();
}

function handleFriendRequest(data) {
    const requests = getFriendRequests();
    if (!requests.find(r => r.from === data.from)) {
        requests.push({ from: data.from, timestamp: data.timestamp || Date.now() });
        setFriendRequests(requests);
        loadFriendRequests();
        toast('Nouvelle demande d\'ami de ' + data.from);
    }
}

function handleFriendAccepted(data) {
    const users = getUsers();
    if (users[currentUser]) {
        if (!users[currentUser].friends.includes(data.username)) {
            users[currentUser].friends.push(data.username);
            setUsers(users);
            loadChatList();
            toast(data.username + ' est maintenant ton ami !');
        }
    }
}

function handleStoryLike(data) {
    toast(data.username + ' a aimé ta story ❤️');
}

function handleStoryComment(data) {
    toast(data.username + ' a commenté ta story');
}

function handleGroupMessage(gid, data) {
    const isNew = addMessageIfNew(gid, data);
    if (!isNew) return;
    if (currentChat === gid && currentChatType === 'group') {
        appendMessage(data);
    }
    loadChatList();
}

function subscribeToChannels() {
    // 1. Registre partagé (comptes utilisateurs)
    syncRegistry();

    // 2. Channel personnel (DMs, snaps, amis, réactions story)
    const personalCh = ably.channels.get('user:' + currentUser);
    personalCh.subscribe('message', (msg) => handlePersonalMessage(msg.data));
    personalCh.subscribe('snap', (msg) => handlePersonalSnap(msg.data));
    personalCh.subscribe('friend_request', (msg) => handleFriendRequest(msg.data));
    personalCh.subscribe('friend_accepted', (msg) => handleFriendAccepted(msg.data));
    personalCh.subscribe('story_like', (msg) => handleStoryLike(msg.data));
    personalCh.subscribe('story_comment', (msg) => handleStoryComment(msg.data));
    personalCh.presence.enter({ username: currentUser });

    // Rattrapage : tout ce qui est arrivé pendant qu'on était hors-ligne
    replayChannelHistory(personalCh, 'personal:' + currentUser, (name, data) => {
        switch (name) {
            case 'message': handlePersonalMessage(data); break;
            case 'snap': handlePersonalSnap(data); break;
            case 'friend_request': handleFriendRequest(data); break;
            case 'friend_accepted': handleFriendAccepted(data); break;
            case 'story_like': handleStoryLike(data); break;
            case 'story_comment': handleStoryComment(data); break;
        }
    });

    // 3. Stories globales (un seul abonnement, pas un par appel de loadStories)
    const storiesCh = ably.channels.get('stories:global');
    storiesCh.subscribe('new_story', () => loadStories());

    // 4. Channels des groupes dont on est membre
    const groups = getGroups();
    Object.keys(groups).forEach(gid => {
        if (groups[gid].members.includes(currentUser)) {
            subscribeToGroupChannel(gid);
        }
    });
}

function subscribeToGroupChannel(gid) {
    if (chatChannels[gid]) return;
    const ch = ably.channels.get('group:' + gid);
    chatChannels[gid] = ch;
    ch.subscribe('message', (msg) => handleGroupMessage(gid, msg.data));
    replayChannelHistory(ch, 'group:' + gid, (name, data) => {
        if (name === 'message') handleGroupMessage(gid, data);
    });
}

function getChatId(user1, user2) {
    return [user1, user2].sort().join(':');
}

// ==================== VIEW NAVIGATION ====================
function showView(viewName) {
    const views = document.querySelectorAll('.view');
    views.forEach(v => v.classList.remove('active'));

    const view = document.getElementById('view-' + viewName);
    if (view) {
        view.classList.add('active');
        view.classList.add('fade-in');
        setTimeout(() => view.classList.remove('fade-in'), 200);
    }

    // Update nav
    document.querySelectorAll('.nav-btn').forEach(b => b.classList.remove('active'));
    const navMap = { chats: 0, camera: 1, stories: 2, discover: 3 };
    const navBtns = document.querySelectorAll('.nav-btn');
    if (navMap[viewName] !== undefined && navBtns[navMap[viewName]]) {
        navBtns[navMap[viewName]].classList.add('active');
    }

    // Camera init
    if (viewName === 'camera') {
        startCamera();
    } else {
        stopCamera();
    }

    // Load data for views
    if (viewName === 'chats') loadChatList();
    if (viewName === 'stories') loadStories();
    if (viewName === 'profile') loadProfile();
    if (viewName === 'discover') loadDiscoverFeed();
    if (viewName === 'new-group') loadGroupMembersList();

    // Track previous view for back navigation
    if (!['conversation', 'story-viewer', 'user-profile', 'edit-profile', 'settings', 'new-group'].includes(viewName)) {
        previousView = viewName;
    }
}

function goBack() {
    showView(previousView);
}

// ==================== CAMERA ====================
async function startCamera() {
    try {
        if (cameraStream) {
            cameraStream.getTracks().forEach(t => t.stop());
        }
        cameraStream = await navigator.mediaDevices.getUserMedia({
            video: { facingMode: facingMode, width: { ideal: 1280 }, height: { ideal: 720 } },
            audio: false
        });
        const video = document.getElementById('camera-feed');
        video.srcObject = cameraStream;
    } catch (e) {
        console.error('Camera error:', e);
        toast('Impossible d\'accéder à la caméra');
    }
}

function stopCamera() {
    if (cameraStream) {
        cameraStream.getTracks().forEach(t => t.stop());
        cameraStream = null;
    }
}

function switchCamera() {
    facingMode = facingMode === 'user' ? 'environment' : 'user';
    startCamera();
}

function toggleFlash() {
    if (!cameraStream) return;
    const track = cameraStream.getVideoTracks()[0];
    const capabilities = track.getCapabilities();
    if (capabilities.torch) {
        const current = track.getSettings().torch || false;
        track.applyConstraints({ advanced: [{ torch: !current }] });
    } else {
        toast('Flash non disponible');
    }
}

function captureSnap() {
    const video = document.getElementById('camera-feed');
    const canvas = document.getElementById('camera-canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(video, 0, 0);
    capturedSnapData = canvas.toDataURL('image/jpeg', 0.85);
    capturedSnapType = 'image';
    showSnapPreview();
}

function handleSnapUpload(event) {
    const file = event.target.files[0];
    if (!file) return;

    if (file.type.startsWith('image/')) {
        const reader = new FileReader();
        reader.onload = (e) => {
            capturedSnapData = e.target.result;
            capturedSnapType = 'image';
            showSnapPreview();
        };
        reader.readAsDataURL(file);
    } else if (file.type.startsWith('video/')) {
        const reader = new FileReader();
        reader.onload = (e) => {
            capturedSnapData = e.target.result;
            capturedSnapType = 'video';
            showSnapPreview();
        };
        reader.readAsDataURL(file);
    }
    event.target.value = '';
}

function showSnapPreview() {
    document.getElementById('snap-preview').style.display = 'flex';
    if (capturedSnapType === 'image') {
        document.getElementById('snap-preview-img').src = capturedSnapData;
        document.getElementById('snap-preview-img').style.display = 'block';
        document.getElementById('snap-preview-vid').style.display = 'none';
    } else {
        document.getElementById('snap-preview-vid').src = capturedSnapData;
        document.getElementById('snap-preview-vid').style.display = 'block';
        document.getElementById('snap-preview-img').style.display = 'none';
    }
}

function closeSnapPreview() {
    document.getElementById('snap-preview').style.display = 'none';
    capturedSnapData = null;
    capturedSnapType = null;
}

function addSnapText() { toast('Texte ajouté (bientôt disponible)'); }
function addSnapSticker() { toast('Stickers (bientôt disponible)'); }

// ==================== SEND SNAP TO ====================
function openSendSnapTo() {
    const modal = document.getElementById('send-snap-modal');
    modal.style.display = 'flex';
    const list = document.getElementById('send-snap-list');
    list.innerHTML = '';

    const users = getUsers();
    const me = users[currentUser];

    // Friends
    if (me.friends && me.friends.length > 0) {
        me.friends.forEach(friend => {
            const u = users[friend];
            if (!u) return;
            const item = document.createElement('div');
            item.className = 'send-item';
            item.dataset.username = friend;
            item.innerHTML = `
                <div class="chat-avatar">${u.photo ? `<img src="${u.photo}">` : u.displayName.charAt(0).toUpperCase()}</div>
                <div class="send-name">${u.displayName}</div>
                <div class="send-check"><i class="fas fa-check"></i></div>
            `;
            item.onclick = () => {
                item.classList.toggle('selected');
            };
            list.appendChild(item);
        });
    }

    // Groups
    const groups = getGroups();
    Object.keys(groups).forEach(gid => {
        if (groups[gid].members.includes(currentUser)) {
            const g = groups[gid];
            const item = document.createElement('div');
            item.className = 'send-item';
            item.dataset.groupId = gid;
            item.innerHTML = `
                <div class="chat-avatar" style="background:var(--gradient2)">${g.photo ? `<img src="${g.photo}">` : '<i class="fas fa-users" style="font-size:18px;color:#333"></i>'}</div>
                <div class="send-name">👥 ${g.name}</div>
                <div class="send-check"><i class="fas fa-check"></i></div>
            `;
            item.onclick = () => {
                item.classList.toggle('selected');
            };
            list.appendChild(item);
        }
    });

    // Add a confirm button
    const confirmBtn = document.createElement('button');
    confirmBtn.className = 'btn-primary';
    confirmBtn.style.margin = '16px';
    confirmBtn.textContent = 'Envoyer le Snap';
    confirmBtn.onclick = sendSnapToSelected;
    list.appendChild(confirmBtn);
}

function closeSendSnapTo() {
    document.getElementById('send-snap-modal').style.display = 'none';
}

function sendSnapToSelected() {
    const selected = document.querySelectorAll('#send-snap-list .send-item.selected');
    if (selected.length === 0) return toast('Sélectionne au moins un destinataire');

    selected.forEach(item => {
        const groupId = item.dataset.groupId;
        const username = item.dataset.username;

        if (groupId) {
            sendSnapToGroup(groupId);
        } else if (username) {
            sendSnapToUser(username);
        }
    });

    closeSendSnapTo();
    closeSnapPreview();
    toast('Snap envoyé 🔥');
}

function sendSnapToUser(username) {
    const chatId = getChatId(currentUser, username);
    const msgData = {
        id: generateId(),
        type: 'snap',
        media: capturedSnapData,
        mediaType: capturedSnapType,
        from: currentUser,
        chatId: chatId,
        timestamp: Date.now()
    };

    addMessageIfNew(chatId, msgData);

    // Send via Ably
    const ch = ably.channels.get('user:' + username);
    ch.publish('snap', msgData);

    // Update snap count
    const users = getUsers();
    if (users[currentUser]) {
        users[currentUser].snapCount = (users[currentUser].snapCount || 0) + 1;
        setUsers(users);
    }
}

function sendSnapToGroup(groupId) {
    const groups = getGroups();
    const g = groups[groupId];
    if (!g) return;

    const msgData = {
        id: generateId(),
        type: 'snap',
        media: capturedSnapData,
        mediaType: capturedSnapType,
        from: currentUser,
        chatId: groupId,
        timestamp: Date.now()
    };

    addMessageIfNew(groupId, msgData);

    const ch = ably.channels.get('group:' + groupId);
    ch.publish('message', msgData);
}

// ==================== STORIES ====================
function saveToStory() {
    if (!capturedSnapData) return;

    const stories = getStories();
    stories.push({
        id: 'story_' + Date.now(),
        username: currentUser,
        media: capturedSnapData,
        mediaType: capturedSnapType,
        timestamp: Date.now(),
        views: 0,
        likes: [],
        comments: [],
        duration: capturedSnapType === 'video' ? 15000 : 5000
    });
    setStories(stories);

    // Broadcast story via Ably
    const ch = ably.channels.get('stories:global');
    ch.publish('new_story', { username: currentUser, timestamp: Date.now() });

    closeSnapPreview();
    toast('Story publiée 🔥');
    loadStories();
}

function loadStories() {
    const stories = getStories();
    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;

    // Filter stories from last 24h
    const activeStories = stories.filter(s => (now - s.timestamp) < dayMs);

    // Group by user
    const storyMap = {};
    activeStories.forEach(s => {
        if (!storyMap[s.username]) storyMap[s.username] = [];
        storyMap[s.username].push(s);
    });

    const friendsStories = document.getElementById('friends-stories');
    friendsStories.innerHTML = '<h3>Stories d\'amis</h3>';
    const discoverStories = document.getElementById('discover-stories');
    discoverStories.innerHTML = '<h3>Découvrir</h3>';

    const users = getUsers();
    const me = users[currentUser];
    const friends = me ? me.friends || [] : [];

    Object.keys(storyMap).forEach(username => {
        if (username === currentUser) return;
        const u = users[username];
        if (!u) return;

        const isFriend = friends.includes(username);
        const container = isFriend ? friendsStories : discoverStories;

        const storyItem = document.createElement('div');
        storyItem.className = 'story-item';
        storyItem.innerHTML = `
            <div class="story-avatar">
                ${u.photo ? `<img src="${u.photo}">` : u.displayName.charAt(0).toUpperCase()}
            </div>
            <div class="story-info">
                <div class="story-name">${u.displayName}</div>
                <div class="story-time">${getTimeAgo(storyMap[username][storyMap[username].length - 1].timestamp)}</div>
            </div>
        `;
        storyItem.onclick = () => openStoryViewer(username, storyMap[username]);
        container.appendChild(storyItem);
    });

    // My stories count
    const myStories = storyMap[currentUser] || [];
    const myStoryItem = document.querySelector('.my-story .story-avatar');
    if (myStoryItem) {
        myStoryItem.style.border = myStories.length > 0 ? '3px solid var(--primary)' : '';
    }
}

function openStoryViewer(username, stories) {
    viewingStories = stories;
    currentStoryIndex = 0;
    showView('story-viewer');

    const users = getUsers();
    const u = users[username];

    document.getElementById('sv-avatar').innerHTML = u.photo ? `<img src="${u.photo}">` : u.displayName.charAt(0).toUpperCase();
    document.getElementById('sv-name').textContent = u.displayName;

    displayCurrentStory();

    // Track view
    const allStories = getStories();
    stories.forEach(s => {
        const story = allStories.find(st => st.id === s.id);
        if (story && !story.views) story.views = 0;
        if (story) {
            story.views++;
            const users2 = getUsers();
            if (users2[story.username]) {
                users2[story.username].viewCount = (users2[story.username].viewCount || 0) + 1;
                setUsers(users2);
            }
        }
    });
    setStories(allStories);
}

function displayCurrentStory() {
    if (currentStoryIndex >= viewingStories.length) {
        closeStoryViewer();
        return;
    }

    const story = viewingStories[currentStoryIndex];
    document.getElementById('sv-time').textContent = getTimeAgo(story.timestamp);

    const content = document.getElementById('story-viewer-content');
    if (story.mediaType === 'video') {
        content.innerHTML = `<video src="${story.media}" autoplay loop style="width:100%;height:100%;object-fit:contain"></video>`;
    } else {
        content.innerHTML = `<img src="${story.media}" style="width:100%;height:100%;object-fit:contain">`;
    }

    // Progress bars
    const progress = document.getElementById('story-progress');
    progress.innerHTML = '';
    viewingStories.forEach((_, i) => {
        const bar = document.createElement('div');
        bar.className = 'progress-bar';
        if (i < currentStoryIndex) bar.classList.add('done');
        else if (i === currentStoryIndex) bar.classList.add('active');
        progress.appendChild(bar);
    });

    // Like button state
    const likeBtn = document.getElementById('story-like-btn');
    if (story.likes && story.likes.includes(currentUser)) {
        likeBtn.classList.add('liked');
        likeBtn.innerHTML = '<i class="fas fa-heart"></i>';
    } else {
        likeBtn.classList.remove('liked');
        likeBtn.innerHTML = '<i class="far fa-heart"></i>';
    }

    // Auto advance
    if (storyViewerInterval) clearTimeout(storyViewerInterval);
    storyViewerInterval = setTimeout(() => {
        currentStoryIndex++;
        displayCurrentStory();
    }, story.duration || 5000);

    // Tap left/right
    content.onclick = (e) => {
        const rect = content.getBoundingClientRect();
        const x = e.clientX - rect.left;
        if (x < rect.width / 3) {
            if (currentStoryIndex > 0) {
                currentStoryIndex--;
                displayCurrentStory();
            }
        } else {
            currentStoryIndex++;
            displayCurrentStory();
        }
    };
}

function closeStoryViewer() {
    if (storyViewerInterval) clearTimeout(storyViewerInterval);
    showView('stories');
}

function likeStory() {
    if (!viewingStories[currentStoryIndex]) return;
    const story = viewingStories[currentStoryIndex];
    const allStories = getStories();
    const idx = allStories.findIndex(s => s.id === story.id);
    if (idx === -1) return;

    if (!allStories[idx].likes) allStories[idx].likes = [];
    const likeIdx = allStories[idx].likes.indexOf(currentUser);
    if (likeIdx > -1) {
        allStories[idx].likes.splice(likeIdx, 1);
    } else {
        allStories[idx].likes.push(currentUser);
        // Notify story owner
        if (story.username !== currentUser && ably) {
            const ch = ably.channels.get('user:' + story.username);
            ch.publish('story_like', { username: currentUser, storyId: story.id });
        }
    }
    setStories(allStories);

    // Update button
    const likeBtn = document.getElementById('story-like-btn');
    if (allStories[idx].likes.includes(currentUser)) {
        likeBtn.classList.add('liked');
        likeBtn.innerHTML = '<i class="fas fa-heart"></i>';
    } else {
        likeBtn.classList.remove('liked');
        likeBtn.innerHTML = '<i class="far fa-heart"></i>';
    }
}

function replyToStory() {
    const input = document.getElementById('story-reply-input');
    const text = input.value.trim();
    if (!text) return;

    const story = viewingStories[currentStoryIndex];
    const allStories = getStories();
    const idx = allStories.findIndex(s => s.id === story.id);
    if (idx === -1) return;

    if (!allStories[idx].comments) allStories[idx].comments = [];
    allStories[idx].comments.push({
        username: currentUser,
        text: text,
        timestamp: Date.now()
    });
    setStories(allStories);

    // Notify story owner
    if (story.username !== currentUser && ably) {
        const ch = ably.channels.get('user:' + story.username);
        ch.publish('story_comment', { username: currentUser, text: text, storyId: story.id });
    }

    input.value = '';
    toast('Réponse envoyée');
}

function reactStory() {
    toast('Réactions bientôt disponibles');
}

// ==================== CHAT LIST ====================
function loadChatList() {
    const list = document.getElementById('chat-list');
    if (!list) return;
    list.innerHTML = '';

    const users = getUsers();
    const me = users[currentUser];
    if (!me) return;

    const chatItems = [];

    // DM chats with friends
    (me.friends || []).forEach(friend => {
        const chatId = getChatId(currentUser, friend);
        const msgs = getMessages(chatId);
        const u = users[friend];
        if (!u) return;

        const lastMsg = msgs.length > 0 ? msgs[msgs.length - 1] : null;
        const unread = getDB('unread_' + chatId, 0);

        chatItems.push({
            id: chatId,
            type: 'dm',
            name: u.displayName,
            photo: u.photo,
            username: friend,
            lastMsg: lastMsg ? (lastMsg.type === 'snap' ? '📸 Snap' : lastMsg.text) : 'Commence une conversation',
            lastTime: lastMsg ? lastMsg.timestamp : 0,
            unread: unread,
            online: false
        });
    });

    // Groups
    const groups = getGroups();
    Object.keys(groups).forEach(gid => {
        if (groups[gid].members.includes(currentUser)) {
            const g = groups[gid];
            const msgs = getMessages(gid);
            const lastMsg = msgs.length > 0 ? msgs[msgs.length - 1] : null;
            const unread = getDB('unread_' + gid, 0);

            chatItems.push({
                id: gid,
                type: 'group',
                name: g.name,
                photo: g.photo,
                isGroup: true,
                lastMsg: lastMsg ? (lastMsg.type === 'snap' ? '📸 Snap' : lastMsg.text) : 'Nouveau groupe',
                lastTime: lastMsg ? lastMsg.timestamp : g.createdAt,
                unread: unread
            });
        }
    });

    // Sort by last message time
    chatItems.sort((a, b) => b.lastTime - a.lastTime);

    if (chatItems.length === 0) {
        list.innerHTML = `<div class="empty-state"><i class="fas fa-comments"></i><p>Aucun message</p><p class="sub">Ajoute des amis pour commencer !</p></div>`;
        return;
    }

    chatItems.forEach(item => {
        const div = document.createElement('div');
        div.className = 'chat-item';
        div.innerHTML = `
            <div class="chat-avatar">
                ${item.photo ? `<img src="${item.photo}">` : item.isGroup ? '<i class="fas fa-users" style="font-size:20px;color:#333"></i>' : item.name.charAt(0).toUpperCase()}
                ${item.online ? '<div class="online-dot"></div>' : ''}
            </div>
            <div class="chat-info">
                <div class="chat-name">${item.isGroup ? '<i class="fas fa-users group-icon"></i> ' : ''}${item.name}</div>
                <div class="chat-last-msg">${item.lastMsg}</div>
            </div>
            <div class="chat-meta">
                <div class="chat-time">${item.lastTime ? formatTime(item.lastTime) : ''}</div>
                ${item.unread > 0 ? `<div class="chat-unread">${item.unread}</div>` : ''}
            </div>
        `;
        div.onclick = () => openChat(item.id, item.type, item.name, item.photo, item.username);
        list.appendChild(div);
    });
}

// ==================== CONVERSATION ====================
function openChat(chatId, type, name, photo, username) {
    currentChat = chatId;
    currentChatType = type;

    // Clear unread
    setDB('unread_' + chatId, 0);

    const convName = document.getElementById('conv-name');
    const convAvatar = document.getElementById('conv-avatar');
    const convStatus = document.getElementById('conv-status');

    convName.textContent = name;
    convAvatar.innerHTML = photo ? `<img src="${photo}">` : name.charAt(0).toUpperCase();
    convStatus.textContent = type === 'group' ? `${getGroups()[chatId]?.members?.length || 0} membres` : 'En ligne';

    // Store chat info for reference
    currentChatName = name;
    currentChatPhoto = photo;
    currentChatUsername = username;

    showView('conversation');
    loadMessages(chatId);
}

let currentChatName = '';
let currentChatPhoto = '';
let currentChatUsername = '';

function loadMessages(chatId) {
    const container = document.getElementById('conv-messages');
    container.innerHTML = '';

    const msgs = getMessages(chatId);
    msgs.forEach(msg => appendMessage(msg, false));

    container.scrollTop = container.scrollHeight;
}

function appendMessage(msg, scroll = true) {
    const container = document.getElementById('conv-messages');
    if (!container) return;

    const isMe = msg.from === currentUser;

    const div = document.createElement('div');
    div.className = `msg ${isMe ? 'sent' : 'received'}`;

    if (msg.type === 'snap') {
        div.className += ' snap-msg';
        if (msg.mediaType === 'video') {
            div.innerHTML = `
                <video src="${msg.media}" autoplay loop muted style="width:100%;border-radius:18px;display:block"></video>
                <div class="snap-label"><i class="fas fa-bolt"></i> Snap</div>
            `;
        } else {
            div.innerHTML = `
                <img src="${msg.media}" style="width:100%;border-radius:18px;display:block">
                <div class="snap-label"><i class="fas fa-bolt"></i> Snap</div>
            `;
        }
    } else {
        div.textContent = msg.text;
    }

    const timeDiv = document.createElement('div');
    timeDiv.className = 'msg-time';
    timeDiv.textContent = formatTime(msg.timestamp);
    div.appendChild(timeDiv);

    container.appendChild(div);

    if (scroll) {
        container.scrollTop = container.scrollHeight;
    }
}

function sendMessage() {
    const input = document.getElementById('conv-input');
    const text = input.value.trim();
    if (!text || !currentChat) return;

    const msgData = {
        id: generateId(),
        type: 'text',
        text: text,
        from: currentUser,
        chatId: currentChat,
        timestamp: Date.now()
    };

    addMessageIfNew(currentChat, msgData);

    // Display
    appendMessage(msgData);
    input.value = '';

    // Send via Ably
    if (currentChatType === 'dm') {
        const otherUser = currentChatUsername;
        if (ably && otherUser) {
            const ch = ably.channels.get('user:' + otherUser);
            ch.publish('message', msgData);
        }
    } else if (currentChatType === 'group') {
        if (ably) {
            const ch = ably.channels.get('group:' + currentChat);
            ch.publish('message', msgData);
        }
    }

    loadChatList();
}

function openSnapInConv() {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*,video/*';
    input.onchange = (e) => {
        const file = e.target.files[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = (ev) => {
            const snapData = {
                id: generateId(),
                type: 'snap',
                media: ev.target.result,
                mediaType: file.type.startsWith('video/') ? 'video' : 'image',
                from: currentUser,
                chatId: currentChat,
                timestamp: Date.now()
            };

            addMessageIfNew(currentChat, snapData);
            appendMessage(snapData);

            if (currentChatType === 'dm' && ably) {
                const ch = ably.channels.get('user:' + currentChatUsername);
                ch.publish('snap', snapData);
            } else if (currentChatType === 'group' && ably) {
                const ch = ably.channels.get('group:' + currentChat);
                ch.publish('message', snapData);
            }
        };
        reader.readAsDataURL(file);
    };
    input.click();
}

function startCall(type) {
    toast(`Appel ${type} bientôt disponible`);
}

function showConvInfo() {
    toast('Info conversation bientôt disponible');
}

// ==================== PROFILE ====================
function loadProfile() {
    const users = getUsers();
    const me = users[currentUser];
    if (!me) return;

    document.getElementById('profile-display-name').textContent = me.displayName;
    document.getElementById('profile-username').textContent = '@' + me.username;
    document.getElementById('stat-friends').textContent = me.friends ? me.friends.length : 0;
    document.getElementById('stat-snaps').textContent = me.snapCount || 0;
    document.getElementById('stat-views').textContent = me.viewCount || 0;

    const avatar = document.getElementById('profile-avatar');
    avatar.innerHTML = me.photo ? `<img src="${me.photo}">` : me.displayName.charAt(0).toUpperCase();

    // My stories
    const stories = getStories();
    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;
    const myStories = stories.filter(s => s.username === currentUser && (now - s.timestamp) < dayMs);
    const myStoriesList = document.getElementById('my-stories-list');
    if (myStoriesList) {
        myStoriesList.innerHTML = '';
        myStories.forEach(s => {
            const div = document.createElement('div');
            div.className = 'story-item';
            div.innerHTML = `
                ${s.mediaType === 'video' ? `<video src="${s.media}" style="width:48px;height:48px;border-radius:8px;object-fit:cover"></video>` : `<img src="${s.media}" style="width:48px;height:48px;border-radius:8px;object-fit:cover">`}
                <div class="story-info">
                    <div class="story-name">Ma Story</div>
                    <div class="story-time">${getTimeAgo(s.timestamp)} · ${s.views || 0} vues · ${(s.likes || []).length} ❤️</div>
                </div>
            `;
            myStoriesList.appendChild(div);
        });
    }
}

function changeProfilePhoto() {
    document.getElementById('profile-photo-input').click();
}

function handleProfilePhoto(event) {
    const file = event.target.files[0];
    if (!file) return;

    // Resize image
    const reader = new FileReader();
    reader.onload = (e) => {
        const img = new Image();
        img.onload = () => {
            const canvas = document.createElement('canvas');
            const size = 200;
            canvas.width = size;
            canvas.height = size;
            const ctx = canvas.getContext('2d');
            const min = Math.min(img.width, img.height);
            const sx = (img.width - min) / 2;
            const sy = (img.height - min) / 2;
            ctx.drawImage(img, sx, sy, min, min, 0, 0, size, size);
            const photoData = canvas.toDataURL('image/jpeg', 0.7);

            const users = getUsers();
            users[currentUser].photo = photoData;
            setUsers(users);
            loadProfile();
            toast('Photo de profil mise à jour');

            // Diffuse la mise à jour pour que les autres appareils/comptes la voient
            broadcastRegistry('user_updated', stripPrivate(users[currentUser]));
        };
        img.src = e.target.result;
    };
    reader.readAsDataURL(file);
    event.target.value = '';
}

function editProfile() {
    const users = getUsers();
    const me = users[currentUser];
    document.getElementById('edit-display-name').value = me.displayName;
    document.getElementById('edit-bio').value = me.bio || '';
    showView('edit-profile');
}

function saveProfile() {
    const display = document.getElementById('edit-display-name').value.trim();
    const bio = document.getElementById('edit-bio').value.trim();

    if (!display) return toast('Le nom est requis');

    const users = getUsers();
    users[currentUser].displayName = display;
    users[currentUser].bio = bio;
    setUsers(users);
    loadProfile();
    showView('profile');
    toast('Profil mis à jour');

    // Diffuse la mise à jour pour que les autres appareils/comptes la voient
    broadcastRegistry('user_updated', stripPrivate(users[currentUser]));
}

function showSettings() {
    showView('settings');
}

// ==================== FRIENDS ====================
function searchFriends(query) {
    const container = document.getElementById('friend-results');
    if (!query || query.length < 2) {
        container.innerHTML = `<div class="empty-state"><i class="fas fa-user-friends"></i><p>Cherche des amis par nom d'utilisateur</p></div>`;
        return;
    }

    const users = getUsers();
    const me = users[currentUser];
    const results = Object.values(users).filter(u =>
        u.username !== currentUser &&
        (u.username.includes(query.toLowerCase()) || u.displayName.toLowerCase().includes(query.toLowerCase()))
    );

    container.innerHTML = '';
    if (results.length === 0) {
        container.innerHTML = `<div class="empty-state"><i class="fas fa-search"></i><p>Aucun résultat</p></div>`;
        return;
    }

    results.forEach(u => {
        const isFriend = me.friends && me.friends.includes(u.username);
        const div = document.createElement('div');
        div.className = 'friend-result';
        div.innerHTML = `
            <div class="chat-avatar">${u.photo ? `<img src="${u.photo}">` : u.displayName.charAt(0).toUpperCase()}</div>
            <div class="friend-info">
                <div class="friend-name">${u.displayName}</div>
                <div class="friend-username">@${u.username}</div>
            </div>
            <button class="add-friend-btn ${isFriend ? 'added' : ''}" onclick="sendFriendRequest('${u.username}', this)">
                ${isFriend ? '✓ Ami' : '+ Ajouter'}
            </button>
        `;
        container.appendChild(div);
    });
}

function searchUsers(query) {
    const container = document.getElementById('discover-content');
    if (!query || query.length < 2) {
        loadDiscoverFeed();
        return;
    }

    const users = getUsers();
    const results = Object.values(users).filter(u =>
        u.username !== currentUser &&
        (u.username.includes(query.toLowerCase()) || u.displayName.toLowerCase().includes(query.toLowerCase()))
    );

    container.innerHTML = '';
    if (results.length === 0) {
        container.innerHTML = `<div class="empty-state"><i class="fas fa-search"></i><p>Aucun résultat</p></div>`;
        return;
    }

    results.forEach(u => {
        const isFriend = (users[currentUser].friends || []).includes(u.username);
        const div = document.createElement('div');
        div.className = 'friend-result';
        div.style.cursor = 'pointer';
        div.innerHTML = `
            <div class="chat-avatar">${u.photo ? `<img src="${u.photo}">` : u.displayName.charAt(0).toUpperCase()}</div>
            <div class="friend-info">
                <div class="friend-name">${u.displayName}</div>
                <div class="friend-username">@${u.username}</div>
            </div>
            <button class="add-friend-btn ${isFriend ? 'added' : ''}" onclick="event.stopPropagation();sendFriendRequest('${u.username}', this)">
                ${isFriend ? '✓ Ami' : '+ Ajouter'}
            </button>
        `;
        div.onclick = () => showUserProfile(u.username);
        container.appendChild(div);
    });
}

function sendFriendRequest(username, btn) {
    const users = getUsers();
    if (users[currentUser].friends && users[currentUser].friends.includes(username)) {
        toast('Déjà ami');
        return;
    }

    // Send via Ably
    if (ably) {
        const ch = ably.channels.get('user:' + username);
        ch.publish('friend_request', { from: currentUser, timestamp: Date.now() });
    }

    // Also save locally
    const sent = getDB('sent_requests', []);
    if (!sent.includes(username)) {
        sent.push(username);
        setDB('sent_requests', sent);
    }

    if (btn) {
        btn.textContent = 'Envoyé';
        btn.classList.add('added');
    }
    toast('Demande envoyée à @' + username);
}

function loadFriendRequests() {
    const container = document.getElementById('friend-requests');
    if (!container) return;

    const requests = getFriendRequests();
    const users = getUsers();

    container.innerHTML = '';
    if (requests.length === 0) {
        container.innerHTML = '<p style="color:var(--text3);font-size:13px;padding:8px 0">Aucune demande</p>';
        return;
    }

    requests.forEach(req => {
        const u = users[req.from];
        if (!u) return;

        const div = document.createElement('div');
        div.className = 'friend-request';
        div.innerHTML = `
            <div class="chat-avatar">${u.photo ? `<img src="${u.photo}">` : u.displayName.charAt(0).toUpperCase()}</div>
            <div class="fr-info"><div class="fr-name">${u.displayName}</div></div>
            <div class="fr-actions">
                <button class="fr-accept" onclick="acceptFriend('${u.username}', this)">Accepter</button>
                <button class="fr-decline" onclick="declineFriend('${u.username}', this)">Refuser</button>
            </div>
        `;
        container.appendChild(div);
    });
}

function acceptFriend(username, btn) {
    const users = getUsers();
    if (!users[currentUser].friends) users[currentUser].friends = [];
    if (!users[currentUser].friends.includes(username)) {
        users[currentUser].friends.push(username);
    }
    if (users[username]) {
        if (!users[username].friends) users[username].friends = [];
        if (!users[username].friends.includes(currentUser)) {
            users[username].friends.push(currentUser);
        }
    }
    setUsers(users);

    // Remove from requests
    let requests = getFriendRequests();
    requests = requests.filter(r => r.from !== username);
    setFriendRequests(requests);

    // Notify via Ably
    if (ably) {
        const ch = ably.channels.get('user:' + username);
        ch.publish('friend_accepted', { username: currentUser });
    }

    loadFriendRequests();
    loadChatList();
    toast('Tu es maintenant ami avec ' + username + ' !');
}

function declineFriend(username, btn) {
    let requests = getFriendRequests();
    requests = requests.filter(r => r.from !== username);
    setFriendRequests(requests);
    loadFriendRequests();
}

// ==================== GROUPS ====================
function loadGroupMembersList() {
    const list = document.getElementById('group-members-list');
    list.innerHTML = '';
    selectedGroupMembers = new Set();

    const users = getUsers();
    const me = users[currentUser];
    if (!me || !me.friends) return;

    me.friends.forEach(friend => {
        const u = users[friend];
        if (!u) return;

        const div = document.createElement('div');
        div.className = 'member-select-item';
        div.innerHTML = `
            <div class="chat-avatar">${u.photo ? `<img src="${u.photo}">` : u.displayName.charAt(0).toUpperCase()}</div>
            <div class="ms-name">${u.displayName}</div>
            <div class="ms-check"><i class="fas fa-check"></i></div>
        `;
        div.onclick = () => {
            div.classList.toggle('selected');
            if (selectedGroupMembers.has(friend)) {
                selectedGroupMembers.delete(friend);
            } else {
                selectedGroupMembers.add(friend);
            }
        };
        list.appendChild(div);
    });
}

function handleGroupPhoto(event) {
    const file = event.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (e) => {
        groupPhotoData = e.target.result;
        const preview = document.getElementById('group-photo-preview');
        preview.innerHTML = `<img src="${groupPhotoData}">`;
    };
    reader.readAsDataURL(file);
    event.target.value = '';
}

function createGroup() {
    const name = document.getElementById('group-name').value.trim();
    if (!name) return toast('Donne un nom au groupe');
    if (selectedGroupMembers.size === 0) return toast('Ajoute au moins un membre');

    const groupId = 'grp_' + Date.now();
    const members = [currentUser, ...Array.from(selectedGroupMembers)];

    const groups = getGroups();
    groups[groupId] = {
        id: groupId,
        name: name,
        photo: groupPhotoData,
        members: members,
        admin: currentUser,
        createdAt: Date.now()
    };
    setGroups(groups);

    // Subscribe to group channel
    if (ably) {
        subscribeToGroupChannel(groupId);
    }

    document.getElementById('group-name').value = '';
    groupPhotoData = null;
    selectedGroupMembers = new Set();

    loadChatList();
    showView('chats');
    toast('Groupe créé ! 🔥');
}

// ==================== USER PROFILE ====================
function showUserProfile(username) {
    const users = getUsers();
    const u = users[username];
    if (!u) return;

    document.getElementById('user-profile-display').textContent = u.displayName;
    document.getElementById('user-profile-username').textContent = '@' + u.username;
    const avatar = document.getElementById('user-profile-avatar');
    avatar.innerHTML = u.photo ? `<img src="${u.photo}">` : u.displayName.charAt(0).toUpperCase();

    const actions = document.getElementById('user-profile-actions');
    const isFriend = (users[currentUser].friends || []).includes(username);
    actions.innerHTML = isFriend
        ? `<button class="btn-secondary" onclick="openChat(getChatId(currentUser,'${username}'),'dm','${u.displayName}','${u.photo || ''}','${username}')"><i class="fas fa-comment"></i> Message</button>`
        : `<button class="btn-primary" onclick="sendFriendRequest('${username}', this)" style="display:inline-block">+ Ajouter</button>`;

    // User stories
    const stories = getStories();
    const now = Date.now();
    const userStories = stories.filter(s => s.username === username && (now - s.timestamp) < 24 * 60 * 60 * 1000);
    const list = document.getElementById('user-stories-list');
    list.innerHTML = '';
    if (userStories.length > 0) {
        userStories.forEach(s => {
            const div = document.createElement('div');
            div.className = 'story-item';
            div.innerHTML = `
                ${s.mediaType === 'video' ? `<video src="${s.media}" style="width:48px;height:48px;border-radius:8px;object-fit:cover"></video>` : `<img src="${s.media}" style="width:48px;height:48px;border-radius:8px;object-fit:cover">`}
                <div class="story-info">
                    <div class="story-name">Story</div>
                    <div class="story-time">${getTimeAgo(s.timestamp)} · ${s.views || 0} vues</div>
                </div>
            `;
            div.onclick = () => openStoryViewer(username, userStories);
            list.appendChild(div);
        });
    } else {
        list.innerHTML = '<p style="color:var(--text3);font-size:13px">Aucune story active</p>';
    }

    showView('user-profile');
}

// ==================== EMOJI PICKER ====================
function buildEmojiPicker() {
    const emojis = ['😀','😂','🥰','😎','🤩','😢','😡','👍','👎','❤️','🔥','⭐','🎉','💯','🙏','👋','🤗','😴','🤔','👀','🎵','📸','💬','✨','🌈','🍕','⚽️','🎮','📱','💡','🎯','🚀','💎','🌺','🐱','🐶','🦋','🌙','☀️','🍀'];
    const grid = document.querySelector('.emoji-grid');
    emojis.forEach(e => {
        const span = document.createElement('span');
        span.textContent = e;
        span.onclick = () => {
            const input = document.getElementById('conv-input');
            input.value += e;
            input.focus();
        };
        grid.appendChild(span);
    });
}

function toggleEmojiPicker() {
    const picker = document.getElementById('emoji-picker');
    picker.style.display = picker.style.display === 'none' ? 'block' : 'none';
}

// ==================== HELPERS ====================
function formatTime(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    const now = new Date();
    const diff = now - d;

    if (diff < 60000) return 'à l\'instant';
    if (diff < 3600000) return Math.floor(diff / 60000) + ' min';
    if (diff < 86400000) return d.getHours().toString().padStart(2, '0') + ':' + d.getMinutes().toString().padStart(2, '0');
    return d.getDate() + '/' + (d.getMonth() + 1);
}

function getTimeAgo(ts) {
    const diff = Date.now() - ts;
    if (diff < 60000) return 'à l\'instant';
    if (diff < 3600000) return Math.floor(diff / 60000) + ' min';
    if (diff < 86400000) return Math.floor(diff / 3600000) + ' h';
    return Math.floor(diff / 86400000) + ' j';
}

function toast(msg) {
    const t = document.getElementById('toast');
    t.textContent = msg;
    t.classList.add('show');
    setTimeout(() => t.classList.remove('show'), 2500);
}

// ==================== DISCOVER FEED ====================
function loadDiscoverFeed() {
    const container = document.getElementById('discover-content');
    if (!container) return;
    const stories = getStories();
    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;
    const publicStories = stories.filter(s => (now - s.timestamp) < dayMs);

    // Create story cards
    const users = getUsers();
    const storyMap = {};
    publicStories.forEach(s => {
        if (!storyMap[s.username]) storyMap[s.username] = [];
        storyMap[s.username].push(s);
    });

    container.innerHTML = '';
    Object.keys(storyMap).forEach(username => {
        if (username === currentUser) return;
        const u = users[username];
        if (!u) return;

        const latestStory = storyMap[username][storyMap[username].length - 1];
        const card = document.createElement('div');
        card.className = 'discover-card';
        card.onclick = () => showUserProfile(username);
        card.innerHTML = `
            ${latestStory.mediaType === 'image' ? `<img src="${latestStory.media}">` : `<video src="${latestStory.media}" style="width:100%;height:200px;object-fit:cover"></video>`}
            <div class="discover-card-info">
                <h4>${u.displayName}</h4>
                <p>@${u.username}</p>
                <div class="discover-card-stats">
                    <span><i class="fas fa-eye"></i> ${storyMap[username].reduce((sum, s) => sum + (s.views || 0), 0)}</span>
                    <span><i class="fas fa-heart"></i> ${storyMap[username].reduce((sum, s) => sum + (s.likes || []).length, 0)}</span>
                    <span><i class="fas fa-comment"></i> ${storyMap[username].reduce((sum, s) => sum + (s.comments || []).length, 0)}</span>
                </div>
            </div>
        `;
        container.appendChild(card);
    });

    if (container.children.length === 0) {
        container.innerHTML = `<div class="empty-state"><i class="fas fa-compass"></i><p>Explore et trouve du contenu</p></div>`;
    }
}

// ==================== KEYBOARD SHORTCUT ====================
document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
        const emoji = document.getElementById('emoji-picker');
        if (emoji.style.display !== 'none') {
            emoji.style.display = 'none';
        }
    }
});

// Click outside emoji picker to close
document.addEventListener('click', (e) => {
    const picker = document.getElementById('emoji-picker');
    if (picker.style.display !== 'none' && !picker.contains(e.target) && !e.target.closest('.emoji-btn')) {
        picker.style.display = 'none';
    }
});

// ==================== INIT ON LOAD ====================
document.addEventListener('DOMContentLoaded', init);

// Periodic refresh
setInterval(() => {
    if (currentUser) {
        loadChatList();
        loadFriendRequests();
    }
}, 10000);
