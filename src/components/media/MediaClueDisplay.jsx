import { useRef, useCallback, useEffect, useState } from 'react';
import YouTubePlayer from './YouTubePlayer';
import { socketClient } from '../../services/socket/socketClient';
import './MediaClueDisplay.css';

/**
 * A clue's picture, in a frame that hugs it.
 *
 * The frame is sized from the picture's own shape, as wide as the column
 * allows and no taller than --picture-max-h, so a tall photo (Rufus the hawk
 * is 800 by 1287) is drawn tall and narrow with its corners and shadow on
 * the photo, not centred in a wide box with the shadow round empty space. A
 * stand-in picture comes with its size (server/services/cluePictures.js), so
 * its room is held before it arrives and nothing jumps; any other picture is
 * measured when it loads. Until then the frame is a quiet pulse.
 *
 * A picture that fails is asked for once more on its own, a moment later: a
 * blip on the way from Wikimedia should not cost a clue that cannot be read
 * without its picture. If that fails too it says so rather than showing a
 * broken image, with a way to ask again, and tells `onLost` so the clue's
 * words can have the room back.
 */
const RETRY_MS = 1200;

/* The address asked for again, made different so no cache hands back the
   failure. A picture in the clue itself (data:) is asked for as it is. */
const againUrl = (url, tries) => (tries && /^https?:/i.test(url)
  ? `${url}${url.includes('?') ? '&' : '?'}retry=${tries}`
  : url);

function CluePicture({ question, onLost }) {
  const known = question.mediaWidth > 0 && question.mediaHeight > 0
    ? question.mediaWidth / question.mediaHeight
    : null;
  const [ratio, setRatio] = useState(known);
  // loading, ready, waiting (to ask once more) or failed
  const [state, setState] = useState('loading');
  const [tries, setTries] = useState(0);

  useEffect(() => {
    if (state !== 'waiting') return undefined;
    const timer = setTimeout(() => {
      setTries((t) => t + 1);
      setState('loading');
    }, RETRY_MS);
    return () => clearTimeout(timer);
  }, [state]);

  const failed = useCallback(() => {
    if (tries === 0) {
      setState('waiting');
    } else {
      setState('failed');
      onLost?.(true);
    }
  }, [tries, onLost]);

  const askAgain = () => {
    setTries((t) => t + 1);
    setState('loading');
    onLost?.(false);
  };

  const loaded = useCallback((img) => {
    if (!img) return;
    // An SVG with no size of its own has none to measure, and keeps 4:3.
    if (img.naturalWidth && img.naturalHeight) setRatio((r) => r ?? img.naturalWidth / img.naturalHeight);
    setState('ready');
  }, []);
  // A picture already in the cache can be complete by the time it mounts.
  const seen = useCallback((img) => {
    if (img?.complete && img.naturalWidth) loaded(img);
  }, [loaded]);

  if (state === 'failed') {
    return (
      <div className="media-picture-lost" role="status">
        <p>The picture for this clue did not load.</p>
        <button type="button" className="media-btn" onClick={askAgain}>Try again</button>
      </div>
    );
  }

  return (
    <>
      <div
        className="media-picture"
        data-state={state === 'waiting' ? 'loading' : state}
        data-shape={ratio ? (ratio < 0.9 ? 'tall' : ratio > 1.15 ? 'wide' : 'square') : 'unknown'}
        style={{ '--picture-ratio': ratio ?? 4 / 3 }}
      >
        <img
          key={tries}
          ref={seen}
          src={againUrl(question.mediaData, tries)}
          alt={question.altText || 'Clue image'}
          className="media-clue-image"
          decoding="async"
          onLoad={(e) => loaded(e.currentTarget)}
          onError={failed}
        />
      </div>

      {/* A stand-in picture from Wikimedia Commons is shown with its author
          and licence, as its licence asks (server/services/cluePictures.js). */}
      {question.mediaCredit && (
        <p className="media-credit">
          <span className="media-credit-author">{question.mediaCredit.author}</span>
          {' · '}{question.mediaCredit.license}{' · '}
          <a href={question.mediaCredit.source} target="_blank" rel="noopener noreferrer">Wikimedia Commons</a>
        </p>
      )}
    </>
  );
}

/**
 * Renders media (image or YouTube clip) during gameplay.
 * Used by QuestionModal, GamePage overlay, and HostControlPanel.
 */
export default function MediaClueDisplay({
  question,
  showReplayButton = true,
  hostControls = false,
  roomCode = null,
  compact = false,
  // Fill the column it is given at 16:9, rather than a fixed 300px.
  fill = false,
  // Told when a clip has played to its end, so the clue's clock can start.
  onMediaDone = null,
  // Told true when a picture could not be loaded, and false when asked again.
  onPictureLost = null,
}) {
  const playerRef = useRef(null);

  const handleMediaControl = useCallback((action) => {
    if (roomCode) {
      socketClient.emit('host:media-control', { roomCode, action });
    }
    // Also control local player
    if (playerRef.current) {
      playerRef.current[action]?.();
    }
  }, [roomCode]);

  if (!question?.mediaType) return null;

  // Compact mode for HostControlPanel — just show a badge/thumbnail
  if (compact) {
    if (question.mediaType === 'image') {
      return (
        <div className="media-compact">
          <img
            src={question.mediaData}
            alt={question.altText || 'Clue image'}
            className="media-compact-thumb"
          />
        </div>
      );
    }
    if (question.mediaType === 'youtube') {
      return (
        <div className="media-compact">
          <span className="media-compact-badge">
            {question.audioOnly ? 'Audio clip' : 'Video clip'}
          </span>
        </div>
      );
    }
    return null;
  }

  return (
    <div className={`media-clue-display${fill ? ' is-fill' : ''}`}>
      {question.mediaType === 'image' && question.mediaData && (
        <CluePicture key={question.mediaData} question={question} onLost={onPictureLost} />
      )}

      {question.mediaType === 'youtube' && question.mediaData && (
        <>
          <YouTubePlayer
            ref={playerRef}
            videoId={question.mediaData}
            startTime={question.youtubeStart || 0}
            endTime={question.youtubeEnd}
            autoPlay={true}
            audioOnly={question.audioOnly || false}
            interactive={hostControls}
            fill={fill && !question.audioOnly}
            onEnd={onMediaDone}
            height={question.audioOnly ? 0 : 300}
          />

          <div className="media-controls">
            {showReplayButton && !hostControls && (
              <button
                className="media-btn"
                onClick={() => playerRef.current?.replay()}
              >
                Replay
              </button>
            )}

            {hostControls && (
              <>
                <button
                  className="media-btn"
                  onClick={() => handleMediaControl('play')}
                >
                  Play
                </button>
                <button
                  className="media-btn"
                  onClick={() => handleMediaControl('pause')}
                >
                  Pause
                </button>
                <button
                  className="media-btn"
                  onClick={() => handleMediaControl('replay')}
                >
                  Replay
                </button>
              </>
            )}
          </div>
        </>
      )}
    </div>
  );
}
