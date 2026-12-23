(function (o) {
    var dir = o.path + '/', c = charIDToTypeID;
    var previous = app.documents.length ? app.activeDocument : null;
    var dialogs = app.displayDialogs, doc, auxiliary, proof;
    function closeQuiet(target) {
        if (!target) return;
        try { target.close(SaveOptions.DONOTSAVECHANGES); } catch (e) {}
    }
    function run(id, descriptor) {
        executeAction(c(id), descriptor, DialogModes.NO);
    }
    function selectTransparency() {
        var desc = new ActionDescriptor(), selection = new ActionReference(), alpha = new ActionReference();
        selection.putProperty(c('Chnl'), c('fsel'));
        desc.putReference(c('null'), selection);
        alpha.putEnumerated(c('Chnl'), c('Chnl'), c('Trsp'));
        desc.putReference(c('T   '), alpha);
        run('setd', desc);
    }
    function addMask() {
        var desc = new ActionDescriptor(), ref = new ActionReference();
        desc.putClass(c('Nw  '), c('Chnl'));
        ref.putEnumerated(c('Chnl'), c('Chnl'), c('Msk '));
        desc.putReference(c('At  '), ref);
        desc.putEnumerated(c('Usng'), c('UsrM'), c('RvlS'));
        run('Mk  ', desc);
    }
    function insert(file) {
        auxiliary = app.open(file);
        if (Math.abs(auxiliary.width.as('px') - doc.width.as('px')) > 0.01 ||
            Math.abs(auxiliary.height.as('px') - doc.height.as('px')) > 0.01 ||
            auxiliary.bitsPerChannel !== BitsPerChannelType.SIXTEEN) throw Error('Layer size/depth mismatch');
        auxiliary.activeLayer.duplicate(doc, ElementPlacement.PLACEATBEGINNING);
        auxiliary.close(SaveOptions.DONOTSAVECHANGES);
        auxiliary = null;
        app.activeDocument = doc;
        doc.activeLayer = doc.layers[0];
        return doc.activeLayer;
    }
    try {
        app.displayDialogs = DialogModes.NO;
        var files = [File(dir+'source.tif'), File(dir+'smooth.png'), File(dir+'edges.png')];
        var subjectFile = o.hasMask ? File(dir+'subject-mask.png') : null;
        if (subjectFile) files.push(subjectFile);
        var psd = File(dir+'natural.psd'), jpg = File(dir+'natural.jpg');
        var tif = o.returnTiff ? File(dir+'natural.tif') : null;
        if (psd.exists || jpg.exists || (tif && tif.exists)) throw Error('Output exists');
        for (var i = 0; i < files.length; i++) {
            if (!files[i].exists) throw Error('Missing input');
            for (var j = 0; j < app.documents.length; j++)
                if (app.documents[j].name === files[i].name) throw Error('Input already open');
        }
        doc = app.open(files[0]);
        if (doc.bitsPerChannel !== BitsPerChannelType.SIXTEEN || doc.mode !== DocumentMode.RGB ||
            doc.layers.length !== 1 || !/srgb/i.test(doc.colorProfileName)) throw Error('Expected flat sRGB/16');
        var base = doc.layers[0], clean = insert(files[1]);
        clean.name = '02 | Shadow texture';
        clean.opacity = o.mix;
        var detail = base.duplicate(doc, ElementPlacement.PLACEATBEGINNING);
        doc.activeLayer = detail;
        detail.name = '03 | Edges';
        detail.applyHighPass(1.6);
        detail.blendMode = BlendMode.LINEARLIGHT;
        detail.opacity = o.edges;
        var mask = insert(files[2]);
        selectTransparency();
        mask.remove();
        doc.activeLayer = detail;
        addMask();
        doc.selection.deselect();
        doc.activeChannels = [doc.channels[0],doc.channels[1],doc.channels[2]];
        if (o.lift) {
            auxiliary = doc.duplicate('Midtone proof', true);
            auxiliary.activeLayer.adjustCurves([[0,0],[28,33],[60,76],[110,127],[175,188],[219,227],[255,255]]);
            auxiliary.activeLayer.duplicate(doc,ElementPlacement.PLACEATBEGINNING);
            auxiliary.close(SaveOptions.DONOTSAVECHANGES);
            auxiliary = null;
            app.activeDocument = doc;
            doc.layers[0].name = '04 | Midtones (merged)';
            doc.layers[0].blendMode = BlendMode.LUMINOSITY;
        }
        if (subjectFile) {
            var refGroup = doc.layerSets.add();
            refGroup.name = '05 | Subject Mask (Ref)';
            var subjectRef = base.duplicate(refGroup, ElementPlacement.INSIDE);
            subjectRef.name = 'Subject Masked Copy';
            var smask = insert(subjectFile);
            selectTransparency();
            smask.remove();
            doc.activeLayer = refGroup;
            addMask();
            doc.selection.deselect();
            doc.activeChannels = [doc.channels[0],doc.channels[1],doc.channels[2]];
            refGroup.visible = false;
        }
        var layered = new PhotoshopSaveOptions();
        layered.layers = true;
        layered.alphaChannels = false;
        layered.embedColorProfile = true;
        layered.maximizeCompatibility = true;
        doc.saveAs(psd, layered, true, Extension.LOWERCASE);
        proof = doc.duplicate('Natural proof', true);
        app.activeDocument = proof;
        if (proof.layers.length > 1 || !proof.layers[0].isBackgroundLayer) proof.flatten();
        if (tif) {
            if (Math.abs(proof.width.as('px') - doc.width.as('px')) > 0.01 ||
                Math.abs(proof.height.as('px') - doc.height.as('px')) > 0.01 ||
                proof.bitsPerChannel !== BitsPerChannelType.SIXTEEN || proof.mode !== DocumentMode.RGB ||
                proof.layers.length !== 1 || !/srgb/i.test(proof.colorProfileName))
                throw Error('Expected flat sRGB/16');
            var tiff = new TiffSaveOptions();
            tiff.alphaChannels = false;
            tiff.annotations = false;
            tiff.byteOrder = ByteOrder.IBM;
            tiff.embedColorProfile = true;
            tiff.imageCompression = TIFFEncoding.TIFFLZW;
            tiff.interleaveChannels = true;
            tiff.layers = false;
            tiff.saveImagePyramid = false;
            tiff.spotColors = false;
            tiff.transparency = false;
            proof.saveAs(tif, tiff, true, Extension.LOWERCASE);
        }
        proof.bitsPerChannel = BitsPerChannelType.EIGHT;
        var jpeg = new JPEGSaveOptions();
        jpeg.quality = 12;
        jpeg.embedColorProfile = true;
        jpeg.formatOptions = FormatOptions.STANDARDBASELINE;
        proof.saveAs(jpg, jpeg, true, Extension.LOWERCASE);
        return 'Exported ' + doc.layers.length + ' layers' + (tif ? ' + 16-bit TIFF' : '');
    } finally {
        closeQuiet(proof);
        closeQuiet(auxiliary);
        closeQuiet(doc);
        if (previous) {
            try { app.activeDocument = previous; } catch (e) {}
        }
        app.displayDialogs = dialogs;
    }
})(__OPTIONS__)
