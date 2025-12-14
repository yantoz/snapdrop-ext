RTCPeerConnection = (window.RTCPeerConnection || window.mozRTCPeerConnection || window.webkitRTCPeerConnection);

window.URL = window.URL || window.webkitURL;
window.isRtcSupported = !!RTCPeerConnection;
window.isWSRelayEverything = false;

class ServerConnection {

    constructor() {
        this._connect();
        Events.on('beforeunload', e => this._disconnect());
        Events.on('pagehide', e => this._disconnect());
        document.addEventListener('visibilitychange', e => this._onVisibilityChange());
    }

    _connect() {
        clearTimeout(this._reconnectTimer);
        if (this._isConnected() || this._isConnecting()) return;
        const ws = new WebSocket(this._endpoint());
        ws.binaryType = 'arraybuffer';
        ws.onopen = e => console.log('WS: server connected');
        ws.onmessage = e => this._onMessage(e.data);
        ws.onclose = e => this._onDisconnect();
        ws.onerror = e => console.error(e);
        this._socket = ws;
    }

    _onMessage(msg) {
        msg = JSON.parse(msg);
        if (msg.type == 'relay') {
        }
        else {
            console.log('WS:', msg);
        }
        switch (msg.type) {
            case 'peers':
                Events.fire('peers', msg.peers);
                break;
            case 'peer-joined':
                Events.fire('peer-joined', msg.peer);
                break;
            case 'peer-left':
                Events.fire('peer-left', msg.peerId);
                break;
            case 'signal':
                Events.fire('signal', msg);
                break;
            case 'ping':
                this.send({ type: 'pong' });
                break;
            case 'display-name':
                Events.fire('display-name', msg);
                break;
            case 'relay':
                //console.log("Received relayed message: " + JSON.stringify(msg.type));
                if (!this._peers.peers[msg.sender]) {
                    this._peers.peers[msg.sender] = new Peer(this, msg.sender);
                }
                this._peers.peers[msg.sender]._onMessage(msg.message);
                break;
            default:
                console.error('WS: unkown message type', msg);
        }
    }

    send(message) {
        if (!this._isConnected()) return;
        this._socket.send(JSON.stringify(message));
    }

    _endpoint() {
        // hack to detect if deployment or development environment
        const protocol = location.protocol.startsWith('https') ? 'wss' : 'ws';
        const webrtc = '/fallback';
        const url = protocol + '://' + location.host + location.pathname + 'server' + webrtc;
        return url;
    }

    _disconnect() {
        this.send({ type: 'disconnect' });
        this._socket.onclose = null;
        this._socket.close();
    }

    _onDisconnect() {
        console.log('WS: server disconnected');
        Events.fire('notify-user', 'Connection lost. Retry in 5 seconds...');
        clearTimeout(this._reconnectTimer);
        this._reconnectTimer = setTimeout(_ => this._connect(), 5000);
    }

    _onVisibilityChange() {
        if (document.hidden) return;
        this._connect();
    }

    _isConnected() {
        return this._socket && this._socket.readyState === this._socket.OPEN;
    }

    _isConnecting() {
        return this._socket && this._socket.readyState === this._socket.CONNECTING;
    }
}

class Peer {

    constructor(serverConnection, peerId) {
        this._server = serverConnection;
        this._peerId = peerId;
        this._filesQueue = [];
        this._busy = false;
        this._chunkTimeout = null;
        this._onAnswer = null;
    }

    sendJSON(message, channel=null) {
        message = JSON.stringify(message);
        if (channel)
            channel.send(message);
        else
            this._sendRelayed(message);
    }

    sendFiles(files) {
        var channel = null;
        for (let i = 0; i < files.length; i++) {
            console.log("Queuing: ", files[i]);
            this._filesQueue.push(files[i]);
        }
        this._openWebRTCConnection()
            .then(c => channel = c)
            .catch(err => console.log("Error opening connection, sending relayed"))
            .finally(_ => {
                if (this._busy) return;
                this._dequeueFile(channel);
            });
    }

    sendText(text) {
        const unescaped = btoa(unescape(encodeURIComponent(text)));
        var channel = null;
        this._openWebRTCConnection()
            .then(c => channel = c)
            .catch(err => console.log("Error opening connection, sending relayed"))
            .finally(_ => {
                this.sendJSON({ type: 'text', text: unescaped }, channel);
            });
    }

    refresh() {
    }

    _dequeueFile(channel) {
        if (!this._filesQueue.length) return;
        this._busy = true;
        const file = this._filesQueue.shift();
        this._sendFile(file, channel);
    }

    _sendRelayed(payload) {
        var msg = {
            to: this._peerId,
            type: 'relay',
            message: payload,
        };
        //console.log("Relay message: " + JSON.stringify(msg));
        this._server.send(msg);
    }

    _sendFileChunk(chunk, chunkIndex, channel=null) {
        clearTimeout(this._chunkTimeout);
        //console.log("Sending file chunk, " + chunk.byteLength + " bytes: " + chunk);
        const size = chunk.byteLength;
        const bytes = new Uint8Array(size + (size % 2));
         bytes.set(new Uint8Array(chunk));
        var msg = {
            type: 'chunk',
            id: chunkIndex,
            size: size,
            payload: String.fromCharCode.apply("", new Uint16Array(bytes.buffer)),
        }
        this._chunkTimeout = setTimeout(() => {
            if (this._chunker) this._chunker.retryChunk();
        }, 5000);
        this.sendJSON(msg, channel);
    }

    _sendFile(file, channel=null) {
        this.sendJSON({
            type: 'header',
            name: file.name,
            mime: file.type,
            size: file.size
        }, channel);
        this._chunker = new FileChunker(file,
            (chunk, chunkIndex) => this._sendFileChunk(chunk, chunkIndex, channel),
            offset => this._onPartitionEnd(offset, channel));
        this._chunker.nextPartition();
    }

    _onPartitionEnd(offset, channel=null) {
        this.sendJSON({ type: 'partition', offset: offset }, channel);
    }

    _onReceivedPartitionEnd(offset) {
        this.sendJSON({ type: 'partition-received', offset: offset });
    }

    _sendNextChunk() {
        if (!this._chunker || this._chunker.isFileEnd()) return;
        this._chunker.nextChunk();
    }

    _sendNextPartition() {
        if (!this._chunker || this._chunker.isFileEnd()) return;
        this._chunker.nextPartition();
    }

    _sendProgress(progress) {
        this.sendJSON({ type: 'progress', progress: progress });
    }

    _onMessage(message) {
        message = JSON.parse(message);
        //console.log('RTC:', message.type);
        switch (message.type) {
            case 'header':
                this._onFileHeader(message);
                break;
            case 'chunk':
                var payload = (new Uint16Array([].map.call(message.payload, function(c) {
                    return c.charCodeAt(0)
                }))).buffer.slice(0, message.size);
                //console.log("Received binary: " + payload.byteLength);
                this._onChunkReceived(message, payload);
                break;
            case 'partition':
                this._onReceivedPartitionEnd(message);
                break;
            case 'chunk-received':
                clearTimeout(this._chunkTimeout);
                this._sendNextChunk();
                break;
            case 'partition-received':
                this._sendNextPartition();
                break;
            case 'progress':
                this._onDownloadProgress(message.progress);
                break;
            case 'transfer-complete':
                this._onTransferCompleted();
                break;
            case 'text':
                this._onTextReceived(message);
                break;
            case 'offer':
                this._onWebRTCOffer(message.payload);
                break;
            case 'answer':
                if (this._onAnswer) this._onAnswer(message.payload);
                break;
        }
    }

    _onFileHeader(header) {
        this._lastIndex = -1;
        this._lastProgress = 0;
        this._digester = new FileDigester({
            name: header.name,
            mime: header.mime,
            size: header.size
        }, file => this._onFileReceived(file));
    }

    _onChunkReceived(message, chunk) {

        if (message.id > this._lastIndex) {
            if (chunk.byteLength) this._digester.unchunk(chunk);
            this._lastIndex = message.id;
        }

        const progress = this._digester.progress;
        this._onDownloadProgress(progress);

        // acknowledge chunk received
        this.sendJSON({ type: 'chunk-received' });

        // occasionally notify sender about our progress 
        if (progress - this._lastProgress < 0.01) return;
        this._lastProgress = progress;
        this._sendProgress(progress);
    }

    _onDownloadProgress(progress) {
        Events.fire('file-progress', { sender: this._peerId, progress: progress });
    }

    _onFileReceived(proxyFile) {
        Events.fire('file-received', proxyFile);
        this.sendJSON({ type: 'transfer-complete' });
    }

    _onTransferCompleted() {
        this._onDownloadProgress(1);
        this._reader = null;
        this._busy = false;
        this._dequeueFile();
        Events.fire('notify-user', 'File transfer completed.');
    }

    _onTextReceived(message) {
        const escaped = decodeURIComponent(escape(atob(message.text)));
        Events.fire('text-received', { text: escaped, sender: this._peerId });
    }

    _onWebRTCOffer(offer) {
        const conn = new RTCPeerConnection({
            iceServers: []    // no STUN, no TURN
        });
        conn.ondatachannel = e => {
            const channel = e.channel;
            channel.onmessage = ev => this._onMessage(ev.data);
        }
        conn.onicecandidate = e => {
            if (!e.candidate) {
                const answer = conn.localDescription;
                this._sendRelayed(JSON.stringify({ type: "answer", payload: answer }));
            }
        };
        conn.setRemoteDescription(offer).then(_ => {
            conn.createAnswer().then(answer => {
                conn.setLocalDescription(answer).then(_ => {
                });
            });
        });
    }

    async _openWebRTCConnection() {
        if (!window.isRtcSupported || window.isWSRelayEverything) return null;
        console.log("Opening connection to: ", this._peerId);
        const conn = new RTCPeerConnection({
            iceServers: []    // no STUN, no TURN
        });
        var channelOpen = false;
        const channel = conn.createDataChannel('data');
        channel.onopen = () => channelOpen = true;
        this._onAnswer = (answer) => {
            conn.setRemoteDescription(answer).then(_ => {
            });
        };
        conn.onicecandidate = e => {
            if (!e.candidate) {
                const offer = conn.localDescription;
                this._sendRelayed(JSON.stringify({ type: "offer", payload: offer }));
            }
        };
        conn.createOffer().then(offer => {
            conn.setLocalDescription(offer).then(_ => {
            });
        });
        const start = Date.now();
        while (true) {
            if (channelOpen) return channel;
            if (Date.now()-start > 1000) {
                throw new Error("Timeout opening WebRTC connection");
            }
            await new Promise(resolve => setTimeout(resolve, 50));
        }
    }
}

class PeersManager {

    constructor(serverConnection) {
        this.peers = {};
        this._server = serverConnection;
        this._server._peers = this;
        Events.on('signal', e => this._onMessage(e.detail));
        Events.on('peers', e => this._onPeers(e.detail));
        Events.on('files-selected', e => this._onFilesSelected(e.detail));
        Events.on('send-text', e => this._onSendText(e.detail));
        Events.on('peer-joined', e => this._onPeers([e.detail]));
        Events.on('peer-left', e => this._onPeerLeft(e.detail));
    }

    _onMessage(message) {
        if (!this.peers[message.sender]) return;
        this.peers[message.sender].onServerMessage(message);
    }

    _onPeers(peers) {
        peers.forEach(peer => {
            if (this.peers[peer.id]) {
                this.peers[peer.id].refresh();
                return;
            }
            this.peers[peer.id] = new Peer(this._server, peer.id);
            console.log("Adding WS peer: " + peer.id);
        })
    }

    sendTo(peerId, message) {
        console.log("Sending to: " + peerId);
        this.peers[peerId].send(message);
    }

    _onFilesSelected(message) {
        console.log("Sending files to: " + message.to);
        if (!this.peers[message.to]) {
            console.log("Peer not found: " + message.to);
            return;
        }
        this.peers[message.to].sendFiles(message.files);
    }

    _onSendText(message) {
        console.log("Sending text to: " + message.to);
        if (!this.peers[message.to]) {
            console.log("Peer not found: " + message.to);
            return;
        }
        this.peers[message.to].sendText(message.text);
    }

    _onPeerLeft(peerId) {
        const peer = this.peers[peerId];
        delete this.peers[peerId];
        if (!peer || !peer._peer) return;
        peer._peer.close();
    }

}

class FileChunker {

    constructor(file, onChunk, onPartitionEnd) {
        this._chunkSize = 64000; // 64 KB
        this._maxPartitionSize = 1e6; // 1 MB
        this._offset = 0;
        this._lastChunk = null;
        this._chunkIndex = 0;
        this._partitionSize = 0;
        this._file = file;
        this._onChunk = onChunk;
        this._onPartitionEnd = onPartitionEnd;
        this._reader = new FileReader();
        this._reader.addEventListener('load', e => this._onChunkRead(e.target.result));
    }

    nextChunk() {
        this._chunkIndex++;
        if (this._isPartitionEnd() || this.isFileEnd()) {
            this._onPartitionEnd(this._offset);
            return;
        }
        this._readChunk();
    }

    retryChunk() {
        this._onChunk(this._lastChunk, this._chunkIndex);
    }

    nextPartition() {
        this._partitionSize = 0;
        this._readChunk();
    }

    _readChunk() {
        const chunk = this._file.slice(this._offset, this._offset + this._chunkSize);
        this._reader.readAsArrayBuffer(chunk);
    }

    _onChunkRead(chunk) {
        this._offset += chunk.byteLength;
        this._partitionSize += chunk.byteLength;
        this._lastChunk = chunk;
        this._onChunk(chunk, this._chunkIndex);
    }

    repeatPartition() {
        this._offset -= this._partitionSize;
        this._nextPartition();
    }

    _isPartitionEnd() {
        return this._partitionSize >= this._maxPartitionSize;
    }

    isFileEnd() {
        return this._offset >= this._file.size;
    }

    get progress() {
        return this._offset / this._file.size;
    }
}

class FileDigester {

    constructor(meta, callback) {
        this._buffer = [];
        this._bytesReceived = 0;
        this._size = meta.size;
        this._mime = meta.mime || 'application/octet-stream';
        this._name = meta.name;
        this._callback = callback;
    }

    unchunk(chunk) {
        this._buffer.push(chunk);
        this._bytesReceived += chunk.byteLength || chunk.size;
        const totalChunks = this._buffer.length;
        this.progress = this._bytesReceived / this._size;
        if (isNaN(this.progress)) this.progress = 1

        if (this._bytesReceived < this._size) return;
        // we are done
        let blob = new Blob(this._buffer, { type: this._mime });
        this._callback({
            name: this._name,
            mime: this._mime,
            size: this._size,
            blob: blob
        });
    }

}

class Events {
    static fire(type, detail) {
        window.dispatchEvent(new CustomEvent(type, { detail: detail }));
    }

    static on(type, callback) {
        return window.addEventListener(type, callback, false);
    }
}
