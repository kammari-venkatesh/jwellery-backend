import mongoose from 'mongoose';

import { parseMediaUrl } from '../utils/mediaUrl.js';

const { Schema } = mongoose;

export const catalogueSchemaOptions = {
  timestamps: true,
  strict: 'throw',
  autoIndex: false,
  autoCreate: false,
  bufferCommands: false,
};

export const stableId = {
  type: String,
  required: true,
  immutable: true,
  maxlength: 160,
  match: /^[a-z0-9]+(?:-+[a-z0-9]+)*$/,
};

export const slug = {
  type: String,
  required: true,
  maxlength: 160,
  match: /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
};

export const name = { type: String, trim: true, required: true, maxlength: 180 };

export const catalogueStatus = {
  type: String,
  enum: ['draft', 'active', 'archived'],
  default: 'draft',
  required: true,
};

export function nonNegativeInteger() {
  return {
    type: Number,
    cast: false,
    min: 0,
    validate: { validator: Number.isSafeInteger, message: 'Must be a safe integer' },
  };
}

export function boundedArray(type, max) {
  return {
    type: [type],
    castNonArrays: false,
    validate: { validator: (value) => value.length <= max, message: 'Too many entries' },
  };
}

const embedded = { _id: false, strict: 'throw' };
const imageSchema = new Schema(
  {
    url: {
      type: String,
      required: true,
      maxlength: 2048,
      validate: (value) => Boolean(parseMediaUrl(value)),
    },
    alt: { type: String, trim: true, required: true, maxlength: 250 },
    role: { type: String, enum: ['primary', 'alternate', 'detail', 'scale', 'other'] },
  },
  embedded,
);

export const images = boundedArray(imageSchema, 24);

export const decorativeStoneSchema = new Schema(
  {
    label: { type: String, trim: true, required: true, maxlength: 120 },
    color: { type: String, trim: true, maxlength: 80 },
    shape: { type: String, trim: true, maxlength: 80 },
    setting: { type: String, trim: true, maxlength: 80 },
  },
  embedded,
);
