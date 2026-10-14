#!/usr/bin/env python3
"""Run real local S3 integration with a task-owned container and private credentials."""
import os,pathlib,tempfile,secrets,subprocess,json,time,urllib.request,sys,shutil
os.environ['TMPDIR']='/var/tmp';os.umask(0o077)
root=pathlib.Path(tempfile.mkdtemp(prefix='osc-s3-',dir='/var/tmp'))
name='osc-s3-'+secrets.token_hex(8)
image=os.environ.get('OSC_TEST_S3_IMAGE','opensitechat-s3-test:local')
owned=False;phase='initializing';start=time.monotonic()
def run(args,**kwargs):return subprocess.run(args,check=True,stdout=subprocess.PIPE,stderr=subprocess.PIPE,**kwargs)
try:
 data=root/'data';data.mkdir(mode=0o700);(data/'certs').mkdir(mode=0o700)
 temporary=root/'temporary';temporary.mkdir(mode=0o700)
 secret=secrets.token_hex(32);user='oscfixture';env=root/'minio.env';env.write_text(f'MINIO_ROOT_USER={user}\nMINIO_ROOT_PASSWORD={secret}\n')
 phase='container-start'
 run(['docker','run','--detach','--pull=never','--name',name,'--label','opensitechat.purpose=s3-testing','--user',f'{os.getuid()}:{os.getgid()}','--env-file',str(env),'-p','127.0.0.1::9000','-v',str(data)+':/data','-v',str(temporary)+':/var/tmp','-e','TMPDIR=/var/tmp',image,'--certs-dir','/data/certs','server','/data']);owned=True
 port=run(['docker','inspect','--format','{{(index (index .NetworkSettings.Ports "9000/tcp") 0).HostPort}}',name]).stdout.decode().strip();endpoint='http://127.0.0.1:'+port
 phase='readiness'
 for attempt in range(100):
  try:
   with urllib.request.urlopen(endpoint+'/minio/health/ready',timeout=1)as response:
    if response.status==200:break
  except Exception:time.sleep(.1)
 else:raise RuntimeError('isolated S3 readiness failed')
 config=root/'config.json';config.write_text(json.dumps({'bucket':'osc-test','region':'us-east-1','endpoint':endpoint,'credentials':{'accessKeyId':user,'secretAccessKey':secret},'forcePathStyle':True}))
 script=root/'bucket.mjs';script.write_text("import {S3Client,CreateBucketCommand} from '"+str(pathlib.Path('node_modules/@aws-sdk/client-s3').resolve())+"/dist-cjs/index.js'; import fs from 'node:fs/promises';const c=JSON.parse(await fs.readFile(process.argv[2],'utf8'));const s=new S3Client(c);await s.send(new CreateBucketCommand({Bucket:c.bucket}));s.destroy();")
 phase='create-bucket'
 run(['node',str(script),str(config)])
 child_env=os.environ.copy();child_env['OSC_TEST_S3_CONFIG']=str(config)
 args=['bash','scripts/private-runtime.sh','node_modules/.bin/vitest','run',*sys.argv[1:]]
 phase='vitest'
 with(root/'tests.log').open('w')as f:p=subprocess.run(args,env=child_env,stdout=f,stderr=subprocess.STDOUT)
 # Preserve evidence privately; caller extracts only safe summaries.
 evidence=pathlib.Path(os.environ['OSC_S3_EVIDENCE']) if os.environ.get('OSC_S3_EVIDENCE') else pathlib.Path(tempfile.mkdtemp(prefix='osc-s3-evidence-',dir='/var/tmp'))
 evidence.mkdir(mode=0o700,parents=True,exist_ok=True)
 shutil.copyfile(root/'tests.log',evidence/'s3-real.log')
 print(json.dumps({'exit_code':p.returncode,'seconds':round(time.monotonic()-start,2),'backend':'real isolated MinIO','image':image,'evidence_directory':str(evidence)}),flush=True)
 code=p.returncode
except Exception as error:
 print(json.dumps({'error':type(error).__name__,'phase':phase,'returncode':getattr(error,'returncode',None),'seconds':round(time.monotonic()-start,2)}),flush=True);code=1
finally:
 removed=True
 try:
  inspection=subprocess.run(['docker','inspect','--format','{{index .Config.Labels "opensitechat.purpose"}}',name],stdout=subprocess.PIPE,stderr=subprocess.PIPE)
  if inspection.returncode==0:
   if inspection.stdout.decode().strip()!='s3-testing':raise RuntimeError('S3_CONTAINER_OWNERSHIP_MISMATCH')
   run(['docker','rm','-f',name])
 except Exception:code=1;removed=False
 if removed:shutil.rmtree(root)
sys.exit(code)
