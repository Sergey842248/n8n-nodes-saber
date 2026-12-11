'use strict';

const { src, dest, parallel } = require('gulp');

function copyIcons() {
  return src('nodes/**/*.{png,svg}').pipe(dest('dist/nodes'));
}

exports.build = parallel(copyIcons);
exports.default = parallel(copyIcons);
