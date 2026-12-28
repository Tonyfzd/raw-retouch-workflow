// macOS JXA (osascript -l JavaScript) bridge for ShibaRAW Photoshop 16-bit handoff.
// Invoked with explicit argv only (no shell interpolation):
//   osascript -l JavaScript finish.macos.js <jobDir> <mix> <edges> <lift:0|1> <returnTiff:0|1> <hasMask:0|1> <appPath> <jsxPath>
ObjC.import('Foundation');

function fileExists(path) {
  var isDir = Ref();
  var ok = $.NSFileManager.defaultManager.fileExistsAtPathIsDirectory($(path), isDir);
  return Boolean(ok && !isDir[0]);
}

function anyExists(path) {
  return Boolean($.NSFileManager.defaultManager.fileExistsAtPath($(path)));
}

function fileSize(path) {
  var attrs = $.NSFileManager.defaultManager.attributesOfItemAtPathError($(path), null);
  return attrs ? Number(attrs.objectForKey($.NSFileSize)) : 0;
}

function readUtf8(path) {
  var content = $.NSString.stringWithContentsOfFileEncodingError($(path), $.NSUTF8StringEncoding, null);
  if (!content || content.isNil()) throw new Error('Unable to read ' + path);
  return ObjC.unwrap(content);
}

function run(argv) {
  if (!argv || argv.length < 8) throw new Error('Invalid macOS Photoshop arguments');
  var dir = String(argv[0]).replace(/\/+$/, '');
  var mix = Math.min(100, Math.max(0, parseInt(argv[1], 10)));
  var edges = Math.min(100, Math.max(1, parseInt(argv[2], 10)));
  var lift = String(argv[3]) === '1';
  var returnTiff = String(argv[4]) === '1';
  var hasMask = String(argv[5]) === '1';
  var appPath = String(argv[6]);
  var jsxPath = String(argv[7] || '');

  if (!isFinite(mix) || !isFinite(edges) || !dir || !appPath || !jsxPath) {
    throw new Error('Invalid Photoshop launch options');
  }

  var required = ['source.tif', 'smooth.png', 'edges.png', 'ready.json'];
  if (hasMask) required.push('subject-mask.png');
  for (var i = 0; i < required.length; i++) {
    if (!fileExists(dir + '/' + required[i])) throw new Error('Missing ' + required[i]);
  }

  var outputs = ['natural.psd', 'natural.jpg'];
  if (returnTiff) outputs.push('natural.tif');
  for (var j = 0; j < outputs.length; j++) {
    if (anyExists(dir + '/' + outputs[j])) throw new Error('Output exists: ' + outputs[j]);
  }

  var options = JSON.stringify({
    path: dir,
    mix: mix,
    edges: edges,
    lift: lift,
    returnTiff: returnTiff,
    hasMask: hasMask
  });
  var script = readUtf8(jsxPath).replace('__OPTIONS__', function () { return options; });
  var ps = Application(appPath);
  ps.doJavascript(script);

  for (var k = 0; k < outputs.length; k++) {
    var outPath = dir + '/' + outputs[k];
    if (!fileExists(outPath)) throw new Error('Missing ' + outputs[k]);
    if (fileSize(outPath) <= 0) throw new Error('Empty ' + outputs[k]);
  }
  return 'OK';
}
