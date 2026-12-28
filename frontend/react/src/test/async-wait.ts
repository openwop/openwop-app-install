/**
 * How long `findBy…` and `waitFor` wait before they fail. The library's 1 s is shorter than a
 * lazily imported section takes to load on a gate machine under load (2026-12-27: reauth,
 * boardsLocked, reloadHonesty and campaignGuidedFlow each failed that way once and passed
 * alone). Only a failing wait gets slower; what a test asserts is unchanged.
 */
import { configure } from '@testing-library/react';

configure({ asyncUtilTimeout: 5_000 });
