#!/usr/bin/env python3
"""Build an explicitly unsigned, non-production Windows installer for native validation."""
import argparse,datetime,hashlib,json,os,shutil,subprocess,sys,zipfile
from pathlib import Path

def sha(path):
    h=hashlib.sha256()
    with path.open('rb') as f:
        while b:=f.read(1024*1024):h.update(b)
    return h.hexdigest()

def run(args, cwd=None, log=None):
    if log:
        with log.open('w') as output:
            subprocess.run([str(x) for x in args],cwd=cwd,stdout=output,stderr=subprocess.STDOUT,check=True)
    else:subprocess.run([str(x) for x in args],cwd=cwd,check=True)

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--allow-unsigned-candidate',action='store_true',required=True)
    parser.add_argument('--cache',type=Path,required=True)
    parser.add_argument('--runtime',type=Path,required=True)
    parser.add_argument('--runtime-sha256',required=True)
    parser.add_argument('--runtime-commit',required=True)
    parser.add_argument('--dotnet',required=True)
    parser.add_argument('--version',default='0.2.0')
    args=parser.parse_args()
    import re
    if not re.fullmatch(r'\d+\.\d+\.\d+',args.version):raise ValueError('Invalid setup version')
    root=Path(__file__).resolve().parents[1]
    repo=Path(subprocess.check_output(['git','rev-parse','--show-toplevel'],cwd=root,text=True).strip())
    commit=subprocess.check_output(['git','rev-parse','HEAD'],cwd=root,text=True).strip()
    if subprocess.check_output(['git','status','--porcelain'],cwd=repo,text=True).strip():
        raise RuntimeError('Commit the verified source checkpoint before packaging it')
    stamp=datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%SZ')
    out=root/'artifacts'/('candidate-'+args.version+'-'+commit[:12]+'-'+stamp)
    app=out/'app';app.mkdir(parents=True)
    env=os.environ.copy();env['DOTNET_CLI_TELEMETRY_OPTOUT']='1';os.environ.update(env)
    run([args.dotnet,'test',root/'Tests/Phi.Setup.Tests.csproj','-c','Release'])
    run([args.dotnet,'build',root/'UI/PhiSetup.csproj','-c','Release','-o',app])
    run([args.dotnet,'build',root/'Launcher/Phi.csproj','-c','Release','-o',app])
    dispatch=app/'dispatch'
    run([args.dotnet,'build',root/'Dispatch/Phi.Dispatch.csproj','-c','Release','-o',dispatch])
    run([args.dotnet,'build',root/'Dispatch/PhiSetup.Dispatch.csproj','-c','Release','-o',dispatch])
    for p in app.rglob('*.pdb'):p.unlink()
    if not re.fullmatch(r'[a-f0-9]{40}',args.runtime_commit):raise ValueError('Invalid runtime source commit')
    if not re.fullmatch(r'[a-f0-9]{64}',args.runtime_sha256) or sha(args.runtime)!=args.runtime_sha256:
        raise ValueError('Runtime archive checksum differs')
    run(['git','merge-base','--is-ancestor',args.runtime_commit,commit],cwd=repo)
    runtime=app/'runtime';runtime.mkdir()
    with zipfile.ZipFile(args.runtime) as archive:
        if len(archive.infolist())>5000 or sum(x.file_size for x in archive.infolist())>1024**3:
            raise ValueError('Runtime archive exceeds package limits')
        for entry in archive.infolist():
            name=entry.filename.rstrip('/')
            if not name or ':' in name or chr(92) in name or name.startswith('/') or any(x in ['','..','.'] for x in name.split('/')):
                raise ValueError('Unsafe runtime archive path')
            if (entry.external_attr>>16)&0o170000==0o120000:raise ValueError('Linked runtime archive path')
            if not (runtime/name).resolve().is_relative_to(runtime.resolve()):raise ValueError('Runtime path escaped')
        archive.extractall(runtime)
    binary=runtime/'phi.exe'
    with binary.open('rb') as f:
        if f.read(2)!=b'MZ':raise ValueError('Expected a Windows Phi executable')
        f.seek(60);offset=int.from_bytes(f.read(4),'little');f.seek(offset)
        if f.read(6)!=b'PE'+bytes([0,0,100,134]):raise ValueError('Expected an x64 PE executable')
    runtime_version=json.loads((runtime/'package.json').read_text())['version']
    if not re.fullmatch(r'\d+\.\d+\.\d+-exo\.\d+',runtime_version):raise ValueError('Unexpected Phi version')
    payload=app/'payload';payload.mkdir()
    shutil.copyfile(args.runtime,payload/'phi-windows-x64.zip')
    git_file='Git-2.56.0.2-64-bit.exe'
    git_hash='52188f917b378f00c70ec136bcf090005f30d44fbc4eba0bce759cc6592d60f6'
    if sha(args.cache/git_file)!=git_hash:raise ValueError('Git prerequisite differs')
    shutil.copyfile(args.cache/git_file,payload/git_file)
    lock={'schemaVersion':2,'version':runtime_version,'commit':args.runtime_commit,
          'releaseId':runtime_version+'+'+args.runtime_commit[:12]+'.source.windows-x64',
          'runtime':{'file':'phi-windows-x64.zip','sha256':args.runtime_sha256,'platform':'windows-x64'},
          'git':{'file':git_file,'sha256':git_hash,'signerThumbprint':'C4BA1DE1C1B6049CF0E3FB393640685052199AEB',
                 'url':'https://github.com/git-for-windows/git/releases/download/v2.56.0.windows.2/'+git_file}}
    (payload/'payload.json').write_text(json.dumps(lock,indent=2)+'\n')
    shutil.copyfile(repo/'LICENSE',app/'Phi.LICENSE.txt')
    (app/'NOTICES.txt').write_text(
        'INTERNAL VALIDATION CANDIDATE - NOT A PRODUCTION ROLLOUT PACKAGE\n'
        'Phi for Windows installer: Copyright 2026 Exowatt.\n'
        'Phi runtime: Exowatt-Labs/phi source '+args.runtime_commit+'.\n'
        'Phi license: see Phi.LICENSE.txt. A complete approved runtime notice bundle remains a release gate.\n'
        'Git for Windows 2.56.0.2: vendor-signed prerequisite; licenses included by its installer.\n'
        'Source: https://github.com/git-for-windows/git/tree/v2.56.0.windows.2.\n'
        'Existing machine Git is retained; prerequisite installation is skipped when Git Bash exists.\n'
        'Newtonsoft.Json 13.0.4: MIT; see the bundled package license.\n'
        'NSIS 3.09: https://nsis.sourceforge.io/License - installer engine license.\n')
    tools=app/'tools';tools.mkdir()
    native_tools=[
        ('fd-v10.5.0-x86_64-pc-windows-msvc.zip','a227701b8551c35a9931d9f6da75503cf86d88e182d71fb849a70864c5d57cd7','fd.exe','fd'),
        ('ripgrep-15.2.0-x86_64-pc-windows-msvc.zip','71b2fef860abe467217a538ff31de02f5258807c0129f771846f87bd029aafc5','rg.exe','ripgrep')]
    for filename,want,binary_name,label in native_tools:
        cached=args.cache/filename
        if sha(cached)!=want:raise ValueError('Native tool archive differs')
        vendor=app/'third-party'/label;vendor.mkdir(parents=True)
        with zipfile.ZipFile(cached) as archive:
            for entry in archive.infolist():
                name=entry.filename.rstrip('/')
                if not name or ':' in name or chr(92) in name or name.startswith('/') or any(x in ['','..','.'] for x in name.split('/')):
                    raise ValueError('Unsafe tool archive path')
                if (entry.external_attr>>16)&0o170000==0o120000:raise ValueError('Linked tool archive path')
            archive.extractall(vendor)
        matches=list(vendor.rglob(binary_name))
        if len(matches)!=1:raise ValueError('Native tool binary is ambiguous')
        shutil.copyfile(matches[0],tools/binary_name)
    license_file=Path.home()/'.nuget/packages/newtonsoft.json/13.0.4/LICENSE.md'
    if license_file.exists():shutil.copyfile(license_file,app/'Newtonsoft.Json.LICENSE.md')
    entries=[{'path':p.relative_to(app).as_posix(),'sha256':sha(p),'bytes':p.stat().st_size}
             for p in sorted(app.rglob('*')) if p.is_file()]
    manifest={'schemaVersion':1,'product':'exowatt-phi-windows-v1','setupVersion':args.version,
              'sourceCommit':commit,'channel':'unsigned-validation-candidate','files':entries}
    (app/'install-manifest.json').write_text(json.dumps(manifest,indent=2)+'\n')
    native=out/'native-tests'
    run([args.dotnet,'build',root/'NativeTests/NativeTests.csproj','-c','Release','-o',native])
    native_zip=out/'native-tests.zip'
    with zipfile.ZipFile(native_zip,'w',zipfile.ZIP_DEFLATED) as archive:
        for p in sorted(native.iterdir()):
            if p.suffix.lower() in ['.exe','.dll','.config']:archive.write(p,p.name)
    exe=out/('Phi-Windows-'+args.version+'-UNSIGNED-CANDIDATE.exe')
    run(['makensis','-V3','-DAPP_SOURCE='+str(app),'-DOUTPUT_FILE='+str(exe),
         '-DSETUP_VERSION='+args.version,root/'package/installer.nsi'],log=out/'nsis-build.log')
    shutil.copytree(root/'mdm',out/'mdm')
    detection=out/'mdm/Detect-Phi.ps1'
    template=detection.read_text()
    if template.count('__PHI_MINIMUM_VERSION__')!=1:raise ValueError('MDM version marker differs')
    if template.count('__PHI_PACKAGE_COMMIT__')!=1:raise ValueError('MDM package marker differs')
    detection.write_text(template.replace('__PHI_MINIMUM_VERSION__',args.version).replace('__PHI_PACKAGE_COMMIT__',commit))
    report={'setupVersion':args.version,'sourceCommit':commit,'file':str(exe),
            'sha256':sha(exe),'bytes':exe.stat().st_size,'deployable':False,
            'mdmDetectionSha256':sha(detection),
            'channel':'unsigned-validation-candidate','nativeTestsZip':str(native_zip),
            'nativeTestsSha256':sha(native_zip),
            'remainingGates':['complete notices','native lifecycle validation',
                              'trusted signing','MDM pilot']}
    (out/'build-report.json').write_text(json.dumps(report,indent=2)+'\n')
    print(json.dumps(report,indent=2))
if __name__=='__main__':main()
