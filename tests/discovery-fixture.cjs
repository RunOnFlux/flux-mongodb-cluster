// Disposable integration-test discovery server; never part of the image.
require('node:http').createServer((req, res) => {
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({status:'success', data:[{ip:'127.0.0.1'}]}));
}).listen(4000, '127.0.0.1');
