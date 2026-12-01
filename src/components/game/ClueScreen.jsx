import { useState } from 'react';
import MediaClueDisplay from '../media/MediaClueDisplay';
import './ClueScreen.css';

/* A clue as the show draws one. Words alone fill the screen; a picture, a
   clip or a sound sits beside them inside the same blue, the way the show's
   board puts a video clue on one side and its text on the other, rather than
   stacked above the clue like an attachment. On a phone the two stack.
   A picture that could not be loaded gives the words their room back: its
   note and its Try again sit above them, not beside them. */
export default function ClueScreen({
  clue, text, hostControls = false, roomCode = null, onMediaDone = null,
  // Final Jeopardy sets its clue in its own face.
  textClassName = 'clue-text',
}) {
  const media = Boolean(clue?.mediaType && clue?.mediaData);
  // Which picture was lost, so the next clue starts with its own.
  const [lostFor, setLostFor] = useState(null);
  const lost = media && lostFor === clue.mediaData;
  return (
    <div className={`clue-screen${media && !lost ? ' has-media' : ''}${lost ? ' media-lost' : ''}`}>
      {media && (
        <div className="clue-screen-media">
          <MediaClueDisplay
            question={clue}
            fill
            hostControls={hostControls}
            roomCode={roomCode}
            onMediaDone={onMediaDone}
            onPictureLost={(isLost) => setLostFor(isLost ? clue.mediaData : null)}
          />
        </div>
      )}
      <p className={textClassName}>{text}</p>
    </div>
  );
}
