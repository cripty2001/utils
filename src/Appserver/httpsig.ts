import express from 'express';

const app = express();

app.post(
  '/upload',

  express.raw({
    type: 'application/cbor',
    limit: '100mb',
    inflate: false
  }),

);