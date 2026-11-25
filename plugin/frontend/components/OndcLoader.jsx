import React, { useEffect, useState } from 'react';
import logo from '../ondc-logo.png';
import '../ondcLoader.css';

/*
 * The ONDC logo, animated, while a page or the whole dashboard is loading. Kept apart from the
 * console's own look (ondc.css), because it shows before that is downloaded.
 */

// what the page is still waiting for: its code, and its first requests
let pending = 0;
export const trackLoading = (promise) => {
  pending += 1;
  const done = () => { pending -= 1; };
  promise.then(done, done);
  return promise;
};

export const OndcLoader = ({ label = 'Loading' }) => (
  <div className="ondc-load" role="status">
    <span className="ondc-load-in" aria-hidden="true">
      <i className="pulse-ring a" /><i className="pulse-ring b" />
      <i className="orbit-path"><u /><u /><u /></i>
      <span className="logo"><img src={logo} alt="" /><img className="fill" src={logo} alt="" /></span>
      <i className="run-bar" />
    </span>
    <span className="sr">{label}…</span>
  </div>
);

/** In place of a page whose code is on its way. */
export function PageFallback() {
  useEffect(() => {
    pending += 1;
    return () => { pending -= 1; };
  }, []);
  return <div className="ondc-load-page"><OndcLoader /></div>;
}

/** In place of the whole dashboard. */
export const FrameFallback = () => <div className="ondc-load-frame"><div><OndcLoader label="Opening the ONDC dashboard" /></div></div>;

const SHOWN_MS = 500; // less would be a flicker
const LONGEST_MS = 3000; // past this the page shows its own progress
const FADE_MS = 260;

/** Covers the page panel after a page change until the page has what it needs. Mount it with the path as its key. */
export function PageLoader() {
  const [stage, setStage] = useState('on');
  useEffect(() => {
    const started = Date.now();
    let quiet = 0;
    let fade = null;
    const timer = setInterval(() => {
      const spent = Date.now() - started;
      // two quiet looks in a row: one request often starts the next
      quiet = pending > 0 ? 0 : quiet + 1;
      if (spent < SHOWN_MS || (quiet < 2 && spent < LONGEST_MS)) return;
      clearInterval(timer);
      setStage('leaving');
      fade = setTimeout(() => setStage('off'), FADE_MS);
    }, 70);
    return () => { clearInterval(timer); clearTimeout(fade); };
  }, []);
  if (stage === 'off') return null;
  return <div className={`ondc-load-cover${stage === 'leaving' ? ' leaving' : ''}`}><OndcLoader /></div>;
}
