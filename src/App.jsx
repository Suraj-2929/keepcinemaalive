import { useState, useEffect, useRef, useCallback } from 'react';
import {
  Video,
  VideoOff,
  Mic,
  MicOff,
  MonitorUp,
  MonitorOff,
  PhoneOff,
  Copy,
  Check,
  Film,
  Sparkles,
  Users,
  Volume2,
  VolumeX,
  Maximize2,
  Minimize2,
  Activity,
  RefreshCw,
  AlertCircle,
  Wifi,
  WifiOff,
  ShieldCheck,
  X,
} from 'lucide-react';
import { initializeApp } from 'firebase/app';
import { getAuth, signInAnonymously, onAuthStateChanged } from 'firebase/auth';
import {
  getFirestore,
  doc,
  setDoc,
  updateDoc,
  deleteDoc,
  collection,
  addDoc,
  onSnapshot,
  runTransaction,
  serverTimestamp,
  getDocs,
} from 'firebase/firestore';

// ============================================================
// FIREBASE INITIALIZATION
// ============================================================
const firebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID,
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
  appId: import.meta.env.VITE_FIREBASE_APP_ID,
};

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);

// ============================================================
// CONSTANTS & HELPERS
// ============================================================
const ROOM_CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const HEARTBEAT_INTERVAL_MS = 8000;
const STALE_PEER_THRESHOLD_MS = 32000;
const ICE_WATCHDOG_TIMEOUT_MS = 15000;

const ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun2.l.google.com:19302' },
];

function generateRoomCode() {
  let code = '';
  for (let i = 0; i < 6; i += 1) {
    code += ROOM_CODE_CHARS.charAt(Math.floor(Math.random() * ROOM_CODE_CHARS.length));
  }
  return code;
}

function normalizeRoomCode(input) {
  return input.replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 6);
}

function createSessionId() {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function preferH264(transceiver) {
  if (!transceiver || typeof RTCRtpSender.getCapabilities !== 'function') return;
  try {
    const capabilities = RTCRtpSender.getCapabilities('video');
    if (!capabilities?.codecs) return;
    const h264 = capabilities.codecs.filter((c) => c.mimeType.toLowerCase() === 'video/h264');
    const others = capabilities.codecs.filter((c) => c.mimeType.toLowerCase() !== 'video/h264');
    if (h264.length > 0 && typeof transceiver.setCodecPreferences === 'function') {
      transceiver.setCodecPreferences([...h264, ...others]);
    }
  } catch (err) {
    console.warn('H.264 preference skipped:', err);
  }
}

function enhanceOpusSdp(sdp) {
  if (!sdp) return sdp;
  return sdp.replace(
    /a=fmtp:(\d+) minptime=10;useinbandfec=1/g,
    'a=fmtp:$1 minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1;maxaveragebitrate=192000'
  );
}

// ============================================================
// MAIN COMPONENT
// ============================================================
export default function App() {
  // Auth & Lobby State
  const [user, setUser] = useState(null);
  const [view, setView] = useState('lobby');
  const [roomCode, setRoomCode] = useState('');
  const [joinInput, setJoinInput] = useState('');
  const [lobbyError, setLobbyError] = useState('');
  const [isBusy, setIsBusy] = useState(false);
  const [copied, setCopied] = useState(false);

  // Connection State
  const [connStatus, setConnStatus] = useState('waiting');
  const [statusMessage, setStatusMessage] = useState('Waiting for the other person');
  const [peerPresent, setPeerPresent] = useState(false);

  // Local Media State
  const [camEnabled, setCamEnabled] = useState(false);
  const [micEnabled, setMicEnabled] = useState(false);
  const [isSharingScreen, setIsSharingScreen] = useState(false);
  const [mediaNotice, setMediaNotice] = useState('');
  const [audioBlocked, setAudioBlocked] = useState(false);

  // Remote Media State
  const [remoteCamEnabled, setRemoteCamEnabled] = useState(false);
  const [remoteMicEnabled, setRemoteMicEnabled] = useState(false);
  const [remoteSharingScreen, setRemoteSharingScreen] = useState(false);

  // Cinema Controls & Stats
  const [screenVolume, setScreenVolume] = useState(1);
  const [screenMuted, setScreenMuted] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [showStats, setShowStats] = useState(false);
  const [stats, setStats] = useState({ res: '-', fps: 0, kbps: 0, rtt: '-' });

  // WebRTC & Media Refs
  const pcRef = useRef(null);
  const transceiversRef = useRef({
    mic: null,
    cam: null,
    screenVideo: null,
    screenAudio: null,
  });
  const localStreamsRef = useRef({
    cam: null,
    mic: null,
    screen: null,
  });
  const remoteStreamsRef = useRef(null);

  // DOM Refs
  const localCamVideoRef = useRef(null);
  const remoteCamVideoRef = useRef(null);
  const remoteMicAudioRef = useRef(null);
  const screenVideoRef = useRef(null);
  const screenAudioRef = useRef(null);
  const stageContainerRef = useRef(null);

  // Signaling & Lifecycle Refs
  const unsubscribesRef = useRef([]);
  const heartbeatTimerRef = useRef(null);
  const watchdogTimerRef = useRef(null);
  const statsTimerRef = useRef(null);
  const pendingIceRef = useRef([]);
  const signalQueueRef = useRef(Promise.resolve());
  const activeSessionIdRef = useRef(null);
  const myUidRef = useRef(null);
  const peerUidRef = useRef(null);
  const roomCodeRef = useRef('');
  const roleRef = useRef(null);

  const screenActive = isSharingScreen || remoteSharingScreen;

  const getRemoteStreams = useCallback(() => {
    if (!remoteStreamsRef.current) {
      remoteStreamsRef.current = {
        cam: new MediaStream(),
        mic: new MediaStream(),
        screenVideo: new MediaStream(),
        screenAudio: new MediaStream(),
      };
    }
    return remoteStreamsRef.current;
  }, []);

  // ============================================================
  // ANONYMOUS AUTH
  // ============================================================
  useEffect(() => {
    const unsub = onAuthStateChanged(auth, async (currentUser) => {
      if (currentUser) {
        setUser(currentUser);
        myUidRef.current = currentUser.uid;
      } else {
        try {
          const cred = await signInAnonymously(auth);
          setUser(cred.user);
          myUidRef.current = cred.user.uid;
        } catch (err) {
          console.error('Anonymous auth error:', err);
          setLobbyError('Authentication failed. Make sure Anonymous sign-in is enabled in Firebase.');
        }
      }
    });
    return () => unsub();
  }, []);

  // ============================================================
  // FULLSCREEN LISTENER
  // ============================================================
  useEffect(() => {
    const onFsChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  // ============================================================
  // MEDIA ELEMENT BINDING
  // ============================================================
  const safePlay = useCallback((el, isAudio = false) => {
    if (!el) return;
    const playPromise = el.play();
    if (playPromise && typeof playPromise.catch === 'function') {
      playPromise.catch((err) => {
        if (isAudio && err?.name === 'NotAllowedError') {
          setAudioBlocked(true);
        }
      });
    }
  }, []);

  const attachAllMediaElements = useCallback(() => {
    const remotes = getRemoteStreams();

    if (localCamVideoRef.current) {
      const target = localStreamsRef.current.cam || null;
      if (localCamVideoRef.current.srcObject !== target) {
        localCamVideoRef.current.srcObject = target;
      }
      if (target) safePlay(localCamVideoRef.current);
    }

    if (remoteCamVideoRef.current) {
      if (remoteCamVideoRef.current.srcObject !== remotes.cam) {
        remoteCamVideoRef.current.srcObject = remotes.cam;
      }
      if (remotes.cam.getTracks().length > 0) {
        safePlay(remoteCamVideoRef.current);
      }
    }

    if (remoteMicAudioRef.current) {
      if (remoteMicAudioRef.current.srcObject !== remotes.mic) {
        remoteMicAudioRef.current.srcObject = remotes.mic;
      }
      if (remotes.mic.getTracks().length > 0) {
        safePlay(remoteMicAudioRef.current, true);
      }
    }

    if (screenAudioRef.current) {
      if (screenAudioRef.current.srcObject !== remotes.screenAudio) {
        screenAudioRef.current.srcObject = remotes.screenAudio;
      }
      if (remotes.screenAudio.getTracks().length > 0) {
        safePlay(screenAudioRef.current, true);
      }
    }
  }, [getRemoteStreams, safePlay]);

  useEffect(() => {
    if (view === 'call') {
      attachAllMediaElements();
    }
  }, [view, screenActive, camEnabled, remoteCamEnabled, attachAllMediaElements]);

  useEffect(() => {
    const el = screenVideoRef.current;
    if (!el) return;
    const remotes = getRemoteStreams();

    if (isSharingScreen && localStreamsRef.current.screen) {
      if (el.srcObject !== localStreamsRef.current.screen) {
        el.srcObject = localStreamsRef.current.screen;
      }
      el.muted = true;
      safePlay(el);
    } else if (remoteSharingScreen) {
      if (el.srcObject !== remotes.screenVideo) {
        el.srcObject = remotes.screenVideo;
      }
      el.muted = true;
      safePlay(el);
    } else {
      el.srcObject = null;
    }
  }, [isSharingScreen, remoteSharingScreen, view, getRemoteStreams, safePlay]);

  useEffect(() => {
    if (screenAudioRef.current) {
      screenAudioRef.current.volume = screenMuted ? 0 : screenVolume;
      screenAudioRef.current.muted = screenMuted;
    }
  }, [screenVolume, screenMuted]);

  const unlockAudio = () => {
    setAudioBlocked(false);
    safePlay(remoteMicAudioRef.current, true);
    safePlay(screenAudioRef.current, true);
  };

  // ============================================================
  // BITRATE TUNING & LOCAL TRACK SYNC
  // ============================================================
  const tuneBitrates = useCallback(async (sharing) => {
    const { cam, screenVideo } = transceiversRef.current;
    try {
      if (cam?.sender) {
        const params = cam.sender.getParameters();
        if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
        params.encodings[0].maxBitrate = sharing ? 250_000 : 1_000_000;
        await cam.sender.setParameters(params);
      }
      if (screenVideo?.sender && sharing) {
        const params = screenVideo.sender.getParameters();
        if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
        params.encodings[0].maxBitrate = 2_500_000;
        params.encodings[0].maxFramerate = 30;
        await screenVideo.sender.setParameters(params);
      }
    } catch (err) {
      console.warn('Bitrate tuning skipped:', err);
    }
  }, []);

  const attachLocalTracksToSenders = useCallback(async () => {
    const { mic, cam, screenVideo, screenAudio } = transceiversRef.current;
    const micTrack = localStreamsRef.current.mic?.getAudioTracks()[0] || null;
    const camTrack = localStreamsRef.current.cam?.getVideoTracks()[0] || null;
    const screenVTrack = localStreamsRef.current.screen?.getVideoTracks()[0] || null;
    const screenATrack = localStreamsRef.current.screen?.getAudioTracks()[0] || null;

    if (mic?.sender) await mic.sender.replaceTrack(micTrack).catch((err) => console.warn(err));
    if (cam?.sender) await cam.sender.replaceTrack(camTrack).catch((err) => console.warn(err));
    if (screenVideo?.sender) await screenVideo.sender.replaceTrack(screenVTrack).catch((err) => console.warn(err));
    if (screenAudio?.sender) await screenAudio.sender.replaceTrack(screenATrack).catch((err) => console.warn(err));
  }, []);

  // ============================================================
  // FIRESTORE SIGNALING HELPERS
  // ============================================================
  const sendSignal = useCallback(async (code, payload) => {
    if (!code || !myUidRef.current) return;
    try {
      await addDoc(collection(db, 'rooms', code, 'signals'), {
        ...payload,
        sender: myUidRef.current,
        createdAt: serverTimestamp(),
      });
    } catch (err) {
      console.error('Signal send error:', err);
    }
  }, []);

  const clearOldSignals = useCallback(async (code) => {
    try {
      const oldSigs = await getDocs(collection(db, 'rooms', code, 'signals'));
      await Promise.all(oldSigs.docs.map((d) => deleteDoc(d.ref).catch((err) => console.warn(err))));
    } catch (err) {
      console.warn('Clear signals skipped:', err);
    }
  }, []);

  const updateMyMediaState = useCallback(async (patch) => {
    const code = roomCodeRef.current;
    const myRole = roleRef.current;
    if (!code || !myRole) return;
    try {
      const roomRef = doc(db, 'rooms', code);
      const fieldPatch = {};
      Object.entries(patch).forEach(([k, v]) => {
        fieldPatch[`participants.${myRole}.${k}`] = v;
      });
      await updateDoc(roomRef, fieldPatch);
    } catch (err) {
      console.warn('Media state sync failed:', err);
    }
  }, []);

  // ============================================================
  // CLOSE ONLY PEER CONNECTION (KEEPS LOCAL CAM/MIC ALIVE)
  // ============================================================
  const closePeerConnection = useCallback(() => {
    if (watchdogTimerRef.current) clearTimeout(watchdogTimerRef.current);
    if (statsTimerRef.current) clearInterval(statsTimerRef.current);

    if (pcRef.current) {
      pcRef.current.onicecandidate = null;
      pcRef.current.ontrack = null;
      pcRef.current.onconnectionstatechange = null;
      pcRef.current.close();
      pcRef.current = null;
    }

    if (remoteStreamsRef.current) {
      Object.values(remoteStreamsRef.current).forEach((ms) => {
        ms.getTracks().forEach((t) => ms.removeTrack(t));
      });
    }

    transceiversRef.current = { mic: null, cam: null, screenVideo: null, screenAudio: null };
    pendingIceRef.current = [];
  }, []);

  // ============================================================
  // FULL TEARDOWN ON LEAVE / UNMOUNT
  // ============================================================
  const releaseAllResources = useCallback(() => {
    if (heartbeatTimerRef.current) clearInterval(heartbeatTimerRef.current);
    closePeerConnection();

    unsubscribesRef.current.forEach((fn) => {
      try {
        fn();
      } catch (err) {
        console.warn('Unsubscribe error:', err);
      }
    });
    unsubscribesRef.current = [];

    ['cam', 'mic', 'screen'].forEach((key) => {
      if (localStreamsRef.current[key]) {
        localStreamsRef.current[key].getTracks().forEach((t) => {
          t.onended = null;
          t.stop();
        });
        localStreamsRef.current[key] = null;
      }
    });

    activeSessionIdRef.current = null;
    peerUidRef.current = null;
  }, [closePeerConnection]);

  const handleLeaveRoom = useCallback(async () => {
    const code = roomCodeRef.current;
    const myRole = roleRef.current;

    releaseAllResources();

    if (code && myRole) {
      try {
        await updateDoc(doc(db, 'rooms', code), {
          [`participants.${myRole}`]: null,
        });
      } catch (err) {
        console.warn('Leave room update skipped:', err);
      }
    }

    roomCodeRef.current = '';
    roleRef.current = null;
    setRoomCode('');
    setCamEnabled(false);
    setMicEnabled(false);
    setIsSharingScreen(false);
    setRemoteCamEnabled(false);
    setRemoteMicEnabled(false);
    setRemoteSharingScreen(false);
    setPeerPresent(false);
    setConnStatus('waiting');
    setStatusMessage('Waiting for the other person');
    setMediaNotice('');
    setAudioBlocked(false);
    setView('lobby');
  }, [releaseAllResources]);

  useEffect(() => {
    const onBeforeUnload = () => {
      const code = roomCodeRef.current;
      const myRole = roleRef.current;
      if (code && myRole) {
        updateDoc(doc(db, 'rooms', code), { [`participants.${myRole}`]: null }).catch(() => {
          console.warn('Unload cleanup skipped');
        });
      }
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      releaseAllResources();
    };
  }, [releaseAllResources]);

  // ============================================================
  // CREATE PEER CONNECTION (HOST = OFFERER, GUEST = ANSWERER)
  // ============================================================
  const createPeerConnection = useCallback(
    (code, myRole, sessionId) => {
      closePeerConnection();
      activeSessionIdRef.current = sessionId;

      const remotes = getRemoteStreams();
      const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
      pcRef.current = pc;

      // ONLY Host calls addTransceiver. Guest receives the exact same 4 slots via setRemoteDescription(offer).
      if (myRole === 'host') {
        const micT = pc.addTransceiver('audio', { direction: 'sendrecv' });
        const camT = pc.addTransceiver('video', { direction: 'sendrecv' });
        const screenVideoT = pc.addTransceiver('video', { direction: 'sendrecv' });
        const screenAudioT = pc.addTransceiver('audio', { direction: 'sendrecv' });

        preferH264(camT);
        preferH264(screenVideoT);

        transceiversRef.current = {
          mic: micT,
          cam: camT,
          screenVideo: screenVideoT,
          screenAudio: screenAudioT,
        };
      }

      // Route incoming remote tracks strictly by transceiver slot index (0:mic, 1:cam, 2:screenVideo, 3:screenAudio)
      pc.ontrack = (event) => {
        const { track, transceiver } = event;
        if (!transceiver) return;
        const idx = pc.getTransceivers().indexOf(transceiver);

        let targetStream = null;
        if (idx === 0) targetStream = remotes.mic;
        else if (idx === 1) targetStream = remotes.cam;
        else if (idx === 2) targetStream = remotes.screenVideo;
        else if (idx === 3) targetStream = remotes.screenAudio;

        if (targetStream) {
          targetStream.getTracks().forEach((t) => targetStream.removeTrack(t));
          targetStream.addTrack(track);
          track.onunmute = () => {
            attachAllMediaElements();
          };
          attachAllMediaElements();
        }
      };

      pc.onicecandidate = ({ candidate }) => {
        if (candidate && activeSessionIdRef.current === sessionId) {
          sendSignal(code, {
            type: 'ice',
            sessionId,
            candidate: candidate.toJSON(),
          });
        }
      };

      pc.onconnectionstatechange = () => {
        if (pcRef.current !== pc) return;
        const st = pc.connectionState;
        if (st === 'connected') {
          if (watchdogTimerRef.current) clearTimeout(watchdogTimerRef.current);
          setConnStatus('connected');
          setStatusMessage('Connected');
          attachAllMediaElements();
        } else if (st === 'connecting') {
          setConnStatus('connecting');
          setStatusMessage('Connecting...');
        } else if (st === 'disconnected') {
          setConnStatus('reconnecting');
          setStatusMessage('Reconnecting...');
        } else if (st === 'failed') {
          setConnStatus('failed');
          setStatusMessage('Connection failed — click retry');
        }
      };

      watchdogTimerRef.current = setTimeout(() => {
        if (pcRef.current === pc && pc.connectionState !== 'connected' && peerUidRef.current) {
          setConnStatus('reconnecting');
          setStatusMessage('Connection slow — click retry');
        }
      }, ICE_WATCHDOG_TIMEOUT_MS);

      let lastBytes = 0;
      let lastTime = Date.now();
      statsTimerRef.current = setInterval(async () => {
        if (pcRef.current !== pc || pc.connectionState !== 'connected') return;
        try {
          const report = await pc.getStats();
          let res = '-';
          let fps = 0;
          let bytes = 0;
          let rtt = '-';
          report.forEach((stat) => {
            if (stat.type === 'inbound-rtp' && stat.kind === 'video') {
              if (stat.frameWidth && stat.frameHeight) res = `${stat.frameWidth}x${stat.frameHeight}`;
              if (stat.framesPerSecond) fps = Math.round(stat.framesPerSecond);
              bytes += stat.bytesReceived || 0;
            }
            if (stat.type === 'candidate-pair' && stat.state === 'succeeded' && stat.currentRoundTripTime != null) {
              rtt = `${Math.round(stat.currentRoundTripTime * 1000)} ms`;
            }
          });
          const now = Date.now();
          const dt = (now - lastTime) / 1000;
          const kbps = dt > 0 && lastBytes > 0 ? Math.round(((bytes - lastBytes) * 8) / 1000 / dt) : 0;
          lastBytes = bytes;
          lastTime = now;
          setStats({ res, fps, kbps: Math.max(0, kbps), rtt });
        } catch (err) {
          console.warn('Stats read error:', err);
        }
      }, 2000);

      return pc;
    },
    [closePeerConnection, getRemoteStreams, attachAllMediaElements, sendSignal]
  );

  // ============================================================
  // HOST OFFER TRIGGER
  // ============================================================
  const startHostOffer = useCallback(
    async (code) => {
      const sessionId = createSessionId();
      setConnStatus('connecting');
      setStatusMessage('Connecting...');

      await clearOldSignals(code);
      const pc = createPeerConnection(code, 'host', sessionId);
      await attachLocalTracksToSenders();

      try {
        const offer = await pc.createOffer();
        const enhancedSdp = enhanceOpusSdp(offer.sdp);
        await pc.setLocalDescription({ type: 'offer', sdp: enhancedSdp });
        await sendSignal(code, {
          type: 'offer',
          sessionId,
          description: { type: 'offer', sdp: enhancedSdp },
        });
      } catch (err) {
        console.error('Host offer error:', err);
        setConnStatus('failed');
        setStatusMessage('Failed to start call — click retry');
      }
    },
    [clearOldSignals, createPeerConnection, attachLocalTracksToSenders, sendSignal]
  );

  // ============================================================
  // ROOM SUBSCRIPTION & SIGNAL HANDLING
  // ============================================================
  const startRoomSession = useCallback(
    async (code, myRole) => {
      roomCodeRef.current = code;
      roleRef.current = myRole;
      setRoomCode(code);
      setView('call');

      const otherRole = myRole === 'host' ? 'guest' : 'host';
      const roomRef = doc(db, 'rooms', code);

      const unsubRoom = onSnapshot(roomRef, (snap) => {
        if (!snap.exists()) {
          setStatusMessage('Room no longer exists');
          return;
        }
        const data = snap.data();
        const other = data?.participants?.[otherRole];

        if (other && other.uid) {
          const isNewPeer = peerUidRef.current !== other.uid;
          peerUidRef.current = other.uid;
          setPeerPresent(true);
          setRemoteCamEnabled(Boolean(other.camOn));
          setRemoteMicEnabled(Boolean(other.micOn));
          setRemoteSharingScreen(Boolean(other.screenOn));

          if (isNewPeer && myRole === 'host') {
            startHostOffer(code);
          } else if (isNewPeer && myRole === 'guest') {
            setConnStatus('connecting');
            setStatusMessage('Connecting...');
          }
        } else {
          const hadPeer = Boolean(peerUidRef.current);
          peerUidRef.current = null;
          setPeerPresent(false);
          setRemoteCamEnabled(false);
          setRemoteMicEnabled(false);
          setRemoteSharingScreen(false);
          setConnStatus('waiting');
          setStatusMessage('Waiting for the other person');
          if (hadPeer) {
            activeSessionIdRef.current = null;
            closePeerConnection();
          }
        }
      });

      const sigCol = collection(db, 'rooms', code, 'signals');
      const unsubSig = onSnapshot(sigCol, (snap) => {
        snap.docChanges().forEach((change) => {
          if (change.type !== 'added') return;
          const sig = change.doc.data();
          if (sig.sender === myUidRef.current) return;

          signalQueueRef.current = signalQueueRef.current.then(async () => {
            try {
              if (sig.type === 'reconnect-request' && myRole === 'host') {
                await startHostOffer(code);
              } else if (sig.type === 'offer' && myRole === 'guest' && sig.description) {
                setConnStatus('connecting');
                setStatusMessage('Connecting...');

                const pc = createPeerConnection(code, 'guest', sig.sessionId);
                await pc.setRemoteDescription(sig.description);

                // Bind to the 4 transceivers created from Host's offer and switch them to sendrecv
                const ts = pc.getTransceivers();
                ts.forEach((t) => {
                  t.direction = 'sendrecv';
                });
                transceiversRef.current = {
                  mic: ts[0] || null,
                  cam: ts[1] || null,
                  screenVideo: ts[2] || null,
                  screenAudio: ts[3] || null,
                };

                await attachLocalTracksToSenders();

                while (pendingIceRef.current.length > 0) {
                  const queued = pendingIceRef.current.shift();
                  await pc.addIceCandidate(queued).catch((err) => console.warn('ICE add error:', err));
                }

                const answer = await pc.createAnswer();
                const enhancedSdp = enhanceOpusSdp(answer.sdp);
                await pc.setLocalDescription({ type: 'answer', sdp: enhancedSdp });
                await sendSignal(code, {
                  type: 'answer',
                  sessionId: sig.sessionId,
                  description: { type: 'answer', sdp: enhancedSdp },
                });
                attachAllMediaElements();
              } else if (sig.type === 'answer' && myRole === 'host' && sig.description) {
                const pc = pcRef.current;
                if (!pc || sig.sessionId !== activeSessionIdRef.current) return;
                if (pc.signalingState !== 'have-local-offer') return;

                await pc.setRemoteDescription(sig.description);
                while (pendingIceRef.current.length > 0) {
                  const queued = pendingIceRef.current.shift();
                  await pc.addIceCandidate(queued).catch((err) => console.warn('ICE add error:', err));
                }
                attachAllMediaElements();
              } else if (sig.type === 'ice' && sig.candidate) {
                const pc = pcRef.current;
                const candidate = new RTCIceCandidate(sig.candidate);

                if (pc && sig.sessionId === activeSessionIdRef.current && pc.remoteDescription?.type) {
                  await pc.addIceCandidate(candidate).catch((err) => console.warn('ICE add error:', err));
                } else if (!activeSessionIdRef.current || sig.sessionId === activeSessionIdRef.current) {
                  pendingIceRef.current.push(candidate);
                }
              }
            } catch (err) {
              console.error('Signal handling error:', err);
            } finally {
              deleteDoc(change.doc.ref).catch((err) => console.warn(err));
            }
          });
        });
      });

      unsubscribesRef.current = [unsubRoom, unsubSig];

      heartbeatTimerRef.current = setInterval(() => {
        updateDoc(roomRef, {
          [`participants.${myRole}.lastSeen`]: Date.now(),
        }).catch((err) => console.warn('Heartbeat skipped:', err));
      }, HEARTBEAT_INTERVAL_MS);
    },
    [
      startHostOffer,
      closePeerConnection,
      createPeerConnection,
      attachLocalTracksToSenders,
      sendSignal,
      attachAllMediaElements,
    ]
  );

  // ============================================================
  // CREATE & JOIN ROOM
  // ============================================================
  const handleCreateRoom = async () => {
    if (!user) {
      setLobbyError('Connecting to Firebase... try again in a moment.');
      return;
    }
    setLobbyError('');
    setIsBusy(true);
    try {
      const code = generateRoomCode();
      await setDoc(doc(db, 'rooms', code), {
        createdAt: serverTimestamp(),
        participants: {
          host: {
            uid: user.uid,
            lastSeen: Date.now(),
            camOn: false,
            micOn: false,
            screenOn: false,
          },
          guest: null,
        },
      });
      await startRoomSession(code, 'host');
    } catch (err) {
      console.error('Create room error:', err);
      setLobbyError('Could not create room. Check your Firestore rules and internet connection.');
    } finally {
      setIsBusy(false);
    }
  };

  const handleJoinRoom = async (e) => {
    e.preventDefault();
    const code = normalizeRoomCode(joinInput);
    if (code.length !== 6) {
      setLobbyError('Enter a valid 6-character room code.');
      return;
    }
    if (!user) {
      setLobbyError('Connecting to Firebase... try again in a moment.');
      return;
    }
    setLobbyError('');
    setIsBusy(true);
    try {
      const roomRef = doc(db, 'rooms', code);
      let assignedRole = null;

      await runTransaction(db, async (tx) => {
        const snap = await tx.get(roomRef);
        if (!snap.exists()) throw new Error('NOT_FOUND');

        const data = snap.data();
        const now = Date.now();
        const host = data?.participants?.host;
        const guest = data?.participants?.guest;

        const hostActive = host?.uid && now - (host.lastSeen || 0) < STALE_PEER_THRESHOLD_MS;
        const guestActive = guest?.uid && now - (guest.lastSeen || 0) < STALE_PEER_THRESHOLD_MS;

        if (host?.uid === user.uid) assignedRole = 'host';
        else if (guest?.uid === user.uid) assignedRole = 'guest';
        else if (!hostActive) assignedRole = 'host';
        else if (!guestActive) assignedRole = 'guest';
        else throw new Error('ROOM_FULL');

        tx.update(roomRef, {
          [`participants.${assignedRole}`]: {
            uid: user.uid,
            lastSeen: now,
            camOn: false,
            micOn: false,
            screenOn: false,
          },
        });
      });

      await startRoomSession(code, assignedRole);
    } catch (err) {
      if (err.message === 'NOT_FOUND') {
        setLobbyError('Room not found. Double-check the 6-character code.');
      } else if (err.message === 'ROOM_FULL') {
        setLobbyError('This room is already full (maximum 2 people).');
      } else {
        console.error('Join room error:', err);
        setLobbyError('Unable to join room right now. Please try again.');
      }
    } finally {
      setIsBusy(false);
    }
  };

  // ============================================================
  // ZERO-RENEGOTIATION MEDIA CONTROLS
  // ============================================================
  const toggleCamera = async () => {
    setMediaNotice('');
    const { cam } = transceiversRef.current;

    if (camEnabled) {
      if (localStreamsRef.current.cam) {
        localStreamsRef.current.cam.getTracks().forEach((t) => t.stop());
        localStreamsRef.current.cam = null;
      }
      if (cam?.sender) await cam.sender.replaceTrack(null).catch((err) => console.warn(err));
      if (localCamVideoRef.current) localCamVideoRef.current.srcObject = null;
      setCamEnabled(false);
      await updateMyMediaState({ camOn: false });
    } else {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
          audio: false,
        });
        const track = stream.getVideoTracks()[0];
        track.contentHint = 'detail';
        localStreamsRef.current.cam = stream;
        if (cam?.sender) {
          await cam.sender.replaceTrack(track);
        }
        if (localCamVideoRef.current) {
          localCamVideoRef.current.srcObject = stream;
          safePlay(localCamVideoRef.current);
        }
        setCamEnabled(true);
        await tuneBitrates(isSharingScreen);
        await updateMyMediaState({ camOn: true });
      } catch (err) {
        console.warn('Camera error:', err);
        setMediaNotice('Camera unavailable or permission denied. Check Chrome site permissions and close other apps using your webcam.');
      }
    }
  };

  const toggleMic = async () => {
    setMediaNotice('');
    const { mic } = transceiversRef.current;

    if (micEnabled) {
      if (localStreamsRef.current.mic) {
        localStreamsRef.current.mic.getTracks().forEach((t) => t.stop());
        localStreamsRef.current.mic = null;
      }
      if (mic?.sender) await mic.sender.replaceTrack(null).catch((err) => console.warn(err));
      setMicEnabled(false);
      await updateMyMediaState({ micOn: false });
    } else {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
          video: false,
        });
        const track = stream.getAudioTracks()[0];
        localStreamsRef.current.mic = stream;
        if (mic?.sender) {
          await mic.sender.replaceTrack(track);
        }
        setMicEnabled(true);
        await updateMyMediaState({ micOn: true });
      } catch (err) {
        console.warn('Mic error:', err);
        setMediaNotice('Microphone unavailable or permission denied.');
      }
    }
  };

  const stopScreenShare = useCallback(async () => {
    const { screenVideo, screenAudio } = transceiversRef.current;
    if (localStreamsRef.current.screen) {
      localStreamsRef.current.screen.getTracks().forEach((t) => {
        t.onended = null;
        t.stop();
      });
      localStreamsRef.current.screen = null;
    }
    if (screenVideo?.sender) await screenVideo.sender.replaceTrack(null).catch((err) => console.warn(err));
    if (screenAudio?.sender) await screenAudio.sender.replaceTrack(null).catch((err) => console.warn(err));
    setIsSharingScreen(false);
    await tuneBitrates(false);
    await updateMyMediaState({ screenOn: false });
  }, [tuneBitrates, updateMyMediaState]);

  const toggleScreenShare = async () => {
    setMediaNotice('');
    if (isSharingScreen) {
      await stopScreenShare();
      return;
    }
    if (!navigator.mediaDevices?.getDisplayMedia) {
      setMediaNotice('Screen sharing is not supported on this browser or device.');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: {
          frameRate: { ideal: 30, max: 60 },
          width: { ideal: 1920 },
          height: { ideal: 1080 },
        },
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
      });
      const videoTrack = stream.getVideoTracks()[0];
      const audioTrack = stream.getAudioTracks()[0];

      if (videoTrack) {
        videoTrack.contentHint = 'motion';
        videoTrack.onended = () => {
          stopScreenShare();
        };
      }

      localStreamsRef.current.screen = stream;
      const { screenVideo, screenAudio } = transceiversRef.current;
      if (screenVideo?.sender && videoTrack) await screenVideo.sender.replaceTrack(videoTrack);
      if (screenAudio?.sender) await screenAudio.sender.replaceTrack(audioTrack || null);

      setIsSharingScreen(true);
      await tuneBitrates(true);
      await updateMyMediaState({ screenOn: true });
      if (!audioTrack) {
        setMediaNotice('Screen shared without audio — pick a Chrome tab and check "Share tab audio" for movie sound.');
      }
    } catch (err) {
      if (err?.name !== 'NotAllowedError') {
        console.warn('Screen share error:', err);
        setMediaNotice('Could not start screen sharing.');
      }
    }
  };

  const handleReconnect = () => {
    const code = roomCodeRef.current;
    const myRole = roleRef.current;
    if (!code || !myRole) return;
    setConnStatus('connecting');
    setStatusMessage('Reconnecting...');
    if (myRole === 'host') {
      startHostOffer(code);
    } else {
      sendSignal(code, { type: 'reconnect-request' });
    }
  };

  const copyCode = async () => {
    if (!roomCode) return;
    try {
      await navigator.clipboard.writeText(roomCode);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch (err) {
      console.warn('Clipboard copy failed:', err);
    }
  };

  const toggleFullscreen = async () => {
    if (!stageContainerRef.current) return;
    try {
      if (!document.fullscreenElement) {
        await stageContainerRef.current.requestFullscreen();
      } else {
        await document.exitFullscreen();
      }
    } catch (err) {
      console.warn('Fullscreen toggle skipped:', err);
    }
  };

  // ============================================================
  // LOBBY VIEW
  // ============================================================
  if (view === 'lobby') {
    return (
      <div className="min-h-screen bg-[#0b0d12] text-zinc-100 flex flex-col font-sans selection:bg-amber-500/30 selection:text-amber-200">
        <div className="w-full bg-gradient-to-r from-amber-500/15 via-amber-400/25 to-teal-500/15 border-b border-amber-400/30 py-2.5 px-4 text-center">
          <p className="text-sm font-semibold tracking-wide text-amber-300 flex items-center justify-center gap-2">
            <Sparkles className="w-4 h-4 text-amber-400" />
            For dear Shraddha
          </p>
        </div>

        <main className="flex-1 flex flex-col items-center justify-center p-6">
          <div className="w-full max-w-4xl">
            <div className="text-center mb-10">
              <div className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-zinc-900 border border-zinc-800 text-teal-400 text-xs font-medium mb-4">
                <ShieldCheck className="w-3.5 h-3.5" />
                Private Two-Person Cinema Room
              </div>
              <h1 className="text-4xl sm:text-5xl font-bold tracking-tight text-white flex items-center justify-center gap-3">
                <Film className="w-9 h-9 text-amber-400" />
                Watch Together
              </h1>
              <p className="mt-3 text-zinc-400 text-base sm:text-lg max-w-xl mx-auto">
                Smooth HD screen sharing, crisp stereo audio, and a private video call built for just the two of you.
              </p>
            </div>

            {lobbyError && (
              <div className="mb-6 max-w-lg mx-auto rounded-xl bg-red-500/10 border border-red-500/30 px-4 py-3 text-sm text-red-300 flex items-start gap-2.5">
                <AlertCircle className="w-4 h-4 mt-0.5 shrink-0 text-red-400" />
                <span>{lobbyError}</span>
              </div>
            )}

            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
              <section className="rounded-2xl bg-zinc-900/80 border border-zinc-800/90 p-7 flex flex-col justify-between shadow-xl shadow-black/40">
                <div>
                  <div className="w-11 h-11 rounded-xl bg-amber-500/15 border border-amber-500/30 flex items-center justify-center text-amber-400 mb-5">
                    <Sparkles className="w-5 h-5" />
                  </div>
                  <h2 className="text-xl font-semibold text-white">Create Room</h2>
                  <p className="mt-2 text-sm text-zinc-400 leading-relaxed">
                    Start a private screening room and get a unique 6-character code to share.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={handleCreateRoom}
                  disabled={isBusy}
                  className="mt-7 w-full py-3.5 px-5 rounded-xl bg-amber-500 hover:bg-amber-400 active:bg-amber-600 text-zinc-950 font-semibold transition focus:outline-none focus:ring-2 focus:ring-amber-400 focus:ring-offset-2 focus:ring-offset-zinc-900 disabled:opacity-50 cursor-pointer"
                >
                  {isBusy ? 'Creating room...' : 'Create Room'}
                </button>
              </section>

              <section className="rounded-2xl bg-zinc-900/80 border border-zinc-800/90 p-7 flex flex-col justify-between shadow-xl shadow-black/40">
                <form onSubmit={handleJoinRoom} className="flex flex-col h-full justify-between">
                  <div>
                    <div className="w-11 h-11 rounded-xl bg-teal-500/15 border border-teal-500/30 flex items-center justify-center text-teal-400 mb-5">
                      <Users className="w-5 h-5" />
                    </div>
                    <h2 className="text-xl font-semibold text-white">Join Room</h2>
                    <p className="mt-2 text-sm text-zinc-400 leading-relaxed">
                      Have a 6-character room code? Enter it below to step inside.
                    </p>
                    <input
                      type="text"
                      value={joinInput}
                      onChange={(e) => setJoinInput(e.target.value)}
                      placeholder="e.g. A7K9M2"
                      aria-label="Room code"
                      maxLength={10}
                      className="mt-4 w-full px-4 py-3 rounded-xl bg-zinc-950 border border-zinc-700 text-white placeholder-zinc-500 font-mono text-lg tracking-widest uppercase focus:outline-none focus:border-teal-400 focus:ring-1 focus:ring-teal-400"
                    />
                  </div>
                  <button
                    type="submit"
                    disabled={isBusy}
                    className="mt-5 w-full py-3.5 px-5 rounded-xl bg-teal-500 hover:bg-teal-400 active:bg-teal-600 text-zinc-950 font-semibold transition focus:outline-none focus:ring-2 focus:ring-teal-400 focus:ring-offset-2 focus:ring-offset-zinc-900 disabled:opacity-50 cursor-pointer"
                  >
                    {isBusy ? 'Joining...' : 'Join Room'}
                  </button>
                </form>
              </section>
            </div>
          </div>
        </main>
      </div>
    );
  }

  // ============================================================
  // CALL VIEW
  // ============================================================
  return (
    <div
      ref={stageContainerRef}
      className="h-screen w-screen bg-[#080a0f] text-zinc-100 flex flex-col overflow-hidden font-sans"
    >
      <audio ref={remoteMicAudioRef} autoPlay playsInline />
      <audio ref={screenAudioRef} autoPlay playsInline />

      <header className="h-14 shrink-0 px-4 sm:px-6 bg-zinc-950/90 border-b border-zinc-800/80 flex items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <Film className="w-5 h-5 text-amber-400 shrink-0" />
          <span className="font-semibold text-sm sm:text-base truncate hidden sm:inline">Watch Together</span>
          <button
            type="button"
            onClick={copyCode}
            aria-label="Copy room code"
            className="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-700/80 text-xs sm:text-sm font-mono tracking-wider text-amber-300 transition cursor-pointer"
          >
            <span>{roomCode}</span>
            {copied ? <Check className="w-3.5 h-3.5 text-teal-400" /> : <Copy className="w-3.5 h-3.5 text-zinc-400" />}
          </button>
        </div>

        <div className="flex items-center gap-2.5">
          <div
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium border ${
              connStatus === 'connected'
                ? 'bg-teal-500/10 border-teal-500/30 text-teal-300'
                : connStatus === 'failed'
                ? 'bg-red-500/10 border-red-500/30 text-red-300'
                : 'bg-amber-500/10 border-amber-500/30 text-amber-300'
            }`}
          >
            {connStatus === 'connected' ? <Wifi className="w-3.5 h-3.5" /> : <WifiOff className="w-3.5 h-3.5" />}
            <span>{statusMessage}</span>
          </div>

          {(connStatus === 'failed' || connStatus === 'reconnecting') && peerPresent && (
            <button
              type="button"
              onClick={handleReconnect}
              aria-label="Retry connection"
              className="p-1.5 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 text-amber-300 border border-amber-500/30 cursor-pointer"
            >
              <RefreshCw className="w-4 h-4" />
            </button>
          )}

          <button
            type="button"
            onClick={() => setShowStats((s) => !s)}
            aria-label="Toggle stream stats"
            className={`p-1.5 rounded-lg border transition cursor-pointer ${
              showStats
                ? 'bg-teal-500/20 border-teal-500/40 text-teal-300'
                : 'bg-zinc-900 border-zinc-800 text-zinc-400 hover:text-zinc-200'
            }`}
          >
            <Activity className="w-4 h-4" />
          </button>
        </div>
      </header>

      {audioBlocked && (
        <div className="shrink-0 bg-teal-500/15 border-b border-teal-500/30 px-4 py-2 text-xs sm:text-sm text-teal-200 flex items-center justify-between gap-2">
          <span>Browser paused remote audio. Click to unmute playback.</span>
          <button
            type="button"
            onClick={unlockAudio}
            className="px-3 py-1 rounded-lg bg-teal-500 text-zinc-950 font-semibold text-xs cursor-pointer"
          >
            Enable Audio
          </button>
        </div>
      )}

      {mediaNotice && (
        <div className="shrink-0 bg-amber-500/10 border-b border-amber-500/20 px-4 py-2 text-xs sm:text-sm text-amber-200 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0 text-amber-400" />
            <span>{mediaNotice}</span>
          </div>
          <button
            type="button"
            onClick={() => setMediaNotice('')}
            aria-label="Dismiss notice"
            className="text-amber-300 hover:text-white cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      <main className="relative flex-1 p-3 sm:p-4 overflow-hidden flex items-center justify-center">
        {showStats && (
          <div className="absolute top-5 left-5 z-30 rounded-xl bg-black/80 backdrop-blur border border-zinc-700/80 px-3.5 py-2.5 text-xs font-mono text-zinc-200 space-y-1">
            <div>
              Res: <span className="text-teal-300">{stats.res}</span>
            </div>
            <div>
              FPS: <span className="text-teal-300">{stats.fps}</span>
            </div>
            <div>
              Bitrate: <span className="text-amber-300">{stats.kbps} kbps</span>
            </div>
            <div>
              Ping: <span className="text-amber-300">{stats.rtt}</span>
            </div>
          </div>
        )}

        {screenActive ? (
          <div className="relative w-full h-full rounded-2xl bg-black border border-zinc-800 overflow-hidden flex items-center justify-center">
            <video ref={screenVideoRef} autoPlay playsInline className="w-full h-full object-contain bg-black" />

            <div className="absolute bottom-3 left-3 z-20 flex items-center gap-2 bg-black/75 backdrop-blur px-3 py-1.5 rounded-xl border border-zinc-700/80">
              <span className="text-xs font-medium text-amber-300">
                {isSharingScreen ? 'You are sharing' : 'Other person is sharing'}
              </span>
              {remoteSharingScreen && (
                <>
                  <button
                    type="button"
                    onClick={() => setScreenMuted((m) => !m)}
                    aria-label={screenMuted ? 'Unmute screen audio' : 'Mute screen audio'}
                    className="text-zinc-200 hover:text-white cursor-pointer"
                  >
                    {screenMuted || screenVolume === 0 ? (
                      <VolumeX className="w-4 h-4" />
                    ) : (
                      <Volume2 className="w-4 h-4" />
                    )}
                  </button>
                  <input
                    type="range"
                    min="0"
                    max="1"
                    step="0.05"
                    value={screenMuted ? 0 : screenVolume}
                    onChange={(e) => {
                      setScreenVolume(parseFloat(e.target.value));
                      if (screenMuted) setScreenMuted(false);
                    }}
                    aria-label="Screen share volume"
                    className="w-20 accent-amber-400 cursor-pointer"
                  />
                </>
              )}
              <button
                type="button"
                onClick={toggleFullscreen}
                aria-label="Toggle fullscreen"
                className="text-zinc-200 hover:text-white cursor-pointer ml-1"
              >
                {isFullscreen ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}
              </button>
            </div>

            <div className="absolute top-3 right-3 z-20 flex flex-col gap-2.5 w-36 sm:w-48">
              <div className="relative aspect-video rounded-xl bg-zinc-900 border border-zinc-700 overflow-hidden shadow-lg">
                <video
                  ref={remoteCamVideoRef}
                  autoPlay
                  playsInline
                  className={`w-full h-full object-cover ${remoteCamEnabled ? 'opacity-100' : 'opacity-0'}`}
                />
                {!remoteCamEnabled && (
                  <div className="absolute inset-0 flex items-center justify-center text-zinc-500 text-xs">
                    Other person
                  </div>
                )}
                <span className="absolute bottom-1 left-1.5 px-1.5 py-0.5 rounded bg-black/70 text-[10px] font-medium">
                  Other person
                </span>
              </div>
              <div className="relative aspect-video rounded-xl bg-zinc-900 border border-zinc-700 overflow-hidden shadow-lg">
                <video
                  ref={localCamVideoRef}
                  autoPlay
                  muted
                  playsInline
                  className={`w-full h-full object-cover scale-x-[-1] ${camEnabled ? 'opacity-100' : 'opacity-0'}`}
                />
                {!camEnabled && (
                  <div className="absolute inset-0 flex items-center justify-center text-zinc-500 text-xs">You</div>
                )}
                <span className="absolute bottom-1 left-1.5 px-1.5 py-0.5 rounded bg-black/70 text-[10px] font-medium">
                  You
                </span>
              </div>
            </div>
          </div>
        ) : (
          <div className="w-full h-full max-w-6xl grid grid-cols-1 md:grid-cols-2 gap-3 sm:gap-4 items-center">
            <div className="relative w-full h-full min-h-[200px] max-h-[75vh] rounded-2xl bg-zinc-900 border border-zinc-800 overflow-hidden flex items-center justify-center">
              <video
                ref={remoteCamVideoRef}
                autoPlay
                playsInline
                className={`w-full h-full object-cover ${remoteCamEnabled ? 'opacity-100' : 'opacity-0'}`}
              />
              {!remoteCamEnabled && (
                <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-zinc-500">
                  <div className="w-16 h-16 rounded-full bg-zinc-800 flex items-center justify-center">
                    <Users className="w-7 h-7 text-zinc-400" />
                  </div>
                  <p className="text-sm">
                    {peerPresent ? 'Other person (camera off)' : 'Waiting for the other person...'}
                  </p>
                </div>
              )}
              <div className="absolute bottom-3 left-3 px-2.5 py-1 rounded-lg bg-black/65 backdrop-blur text-xs font-medium flex items-center gap-1.5">
                <span>Other person</span>
                {peerPresent &&
                  (remoteMicEnabled ? (
                    <Mic className="w-3 h-3 text-teal-400" />
                  ) : (
                    <MicOff className="w-3 h-3 text-red-400" />
                  ))}
              </div>
            </div>

            <div className="relative w-full h-full min-h-[200px] max-h-[75vh] rounded-2xl bg-zinc-900 border border-zinc-800 overflow-hidden flex items-center justify-center">
              <video
                ref={localCamVideoRef}
                autoPlay
                muted
                playsInline
                className={`w-full h-full object-cover scale-x-[-1] ${camEnabled ? 'opacity-100' : 'opacity-0'}`}
              />
              {!camEnabled && (
                <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-zinc-500">
                  <div className="w-16 h-16 rounded-full bg-zinc-800 flex items-center justify-center">
                    <VideoOff className="w-7 h-7 text-zinc-400" />
                  </div>
                  <p className="text-sm">You (camera off)</p>
                </div>
              )}
              <div className="absolute bottom-3 left-3 px-2.5 py-1 rounded-lg bg-black/65 backdrop-blur text-xs font-medium flex items-center gap-1.5">
                <span>You</span>
                {micEnabled ? <Mic className="w-3 h-3 text-teal-400" /> : <MicOff className="w-3 h-3 text-red-400" />}
              </div>
            </div>
          </div>
        )}
      </main>

      <footer className="h-20 shrink-0 px-4 bg-zinc-950/95 border-t border-zinc-800/80 flex items-center justify-center gap-3 sm:gap-4">
        <button
          type="button"
          onClick={toggleMic}
          aria-label={micEnabled ? 'Mute microphone' : 'Unmute microphone'}
          className={`flex items-center gap-2 px-4 sm:px-5 py-3 rounded-xl font-medium text-sm transition cursor-pointer ${
            micEnabled
              ? 'bg-zinc-800 hover:bg-zinc-700 text-white border border-zinc-700'
              : 'bg-red-500/20 hover:bg-red-500/30 text-red-300 border border-red-500/40'
          }`}
        >
          {micEnabled ? <Mic className="w-5 h-5" /> : <MicOff className="w-5 h-5" />}
          <span className="hidden sm:inline">{micEnabled ? 'Mute' : 'Unmute'}</span>
        </button>

        <button
          type="button"
          onClick={toggleCamera}
          aria-label={camEnabled ? 'Turn camera off' : 'Turn camera on'}
          className={`flex items-center gap-2 px-4 sm:px-5 py-3 rounded-xl font-medium text-sm transition cursor-pointer ${
            camEnabled
              ? 'bg-zinc-800 hover:bg-zinc-700 text-white border border-zinc-700'
              : 'bg-red-500/20 hover:bg-red-500/30 text-red-300 border border-red-500/40'
          }`}
        >
          {camEnabled ? <Video className="w-5 h-5" /> : <VideoOff className="w-5 h-5" />}
          <span className="hidden sm:inline">{camEnabled ? 'Camera On' : 'Turn Camera On'}</span>
        </button>

        <button
          type="button"
          onClick={toggleScreenShare}
          aria-label={isSharingScreen ? 'Stop sharing screen' : 'Share screen'}
          className={`flex items-center gap-2 px-4 sm:px-5 py-3 rounded-xl font-medium text-sm transition cursor-pointer ${
            isSharingScreen
              ? 'bg-amber-500 hover:bg-amber-400 text-zinc-950 font-semibold'
              : 'bg-teal-500/20 hover:bg-teal-500/30 text-teal-300 border border-teal-500/40'
          }`}
        >
          {isSharingScreen ? <MonitorOff className="w-5 h-5" /> : <MonitorUp className="w-5 h-5" />}
          <span className="hidden sm:inline">{isSharingScreen ? 'Stop Share' : 'Share Screen'}</span>
        </button>

        <button
          type="button"
          onClick={handleLeaveRoom}
          aria-label="Leave room"
          className="flex items-center gap-2 px-4 sm:px-5 py-3 rounded-xl bg-red-600 hover:bg-red-500 text-white font-medium text-sm transition cursor-pointer"
        >
          <PhoneOff className="w-5 h-5" />
          <span className="hidden sm:inline">Leave</span>
        </button>
      </footer>
    </div>
  );
}