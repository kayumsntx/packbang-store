// ==========================================
// DEPENDENCIES
// ==========================================
require('dotenv').config();

const express = require("express");
const cors = require("cors");
const multer = require("multer");
const cloudinary = require('cloudinary').v2;
const { CloudinaryStorage } = require('multer-storage-cloudinary');
const fs = require("fs");
const path = require("path");
const http = require("http");
const { WebSocketServer } = require("ws");
const session = require("express-session");
const MongoStore = require('connect-mongo');
const cookieParser = require("cookie-parser");
const { v4: uuidv4 } = require("uuid");
const QRCode = require('qrcode');
const mongoose = require("mongoose");
const bcrypt = require("bcrypt");
const steadfast = require("./steadfast");

const Category = require("./models/Category");
const Seller = require("./models/Seller");
const SELLER_BACKEND_URL = process.env.SELLER_BACKEND_URL || (process.env.NODE_ENV === "production" ? "https://packbang-seller-backend.onrender.com" : "http://localhost:5000");
const Banner = require("./models/Banner");
const Commission = require("./models/Commission");
const SellerPostSetting = require("./models/SellerPostSetting");

// Helper: Get or initialize Seller Post & Marketplace Settings
async function getSellerPostConfig() {
    try {
        let config = await SellerPostSetting.findOne();
        if (!config) {
            config = await SellerPostSetting.create({
                requireApproval: false,
                itSupportPercent: 1.5,
                adminCommissionPercent: 3.5,
                totalFeePercent: 5.0,
                updatedBy: 'System'
            });
        }
        return config;
    } catch (e) {
        console.error("Error getting seller post config:", e);
        return {
            requireApproval: false,
            itSupportPercent: 1.5,
            adminCommissionPercent: 3.5,
            totalFeePercent: 5.0
        };
    }
}
const PaymentTransaction = require("./models/PaymentTransaction");
const Review = require("./models/Review");
const paymentService = require("./services/paymentService");


const app = express();
const PORT = process.env.PORT || 8000;

const server = http.createServer(app);
const wss = new WebSocketServer({
    server,
    clientTracking: true
});

const wsClients = new Map();
const sellerSignalSseClients = new Set();

// Real-time signal broadcaster for seller dashboard & portal updates
function broadcastSellerSignal(eventData) {
    const payload = JSON.stringify({
        type: 'SELLER_REALTIME_SIGNAL',
        data: eventData || {},
        timestamp: new Date().toISOString()
    });

    if (wss && wss.clients) {
        wss.clients.forEach(client => {
            if (client.readyState === 1) {
                try { client.send(payload); } catch (e) {}
            }
        });
    }

    if (sellerSignalSseClients && sellerSignalSseClients.size > 0) {
        sellerSignalSseClients.forEach(res => {
            try { res.write(`data: ${payload}\n\n`); } catch (e) {}
        });
    }
}


// ==========================================
// DEBUG LOGGING
// ==========================================
console.log('🚀 Starting PackBang application...');
console.log('📡 NODE_ENV:', process.env.NODE_ENV);
console.log('📡 PORT:', process.env.PORT || 8000);
console.log('📡 MONGODB_URI exists:', !!process.env.MONGODB_URI);

// ==========================================
// MONGODB CONNECTION
// ==========================================
const MONGODB_URI = process.env.MONGODB_URI || "mongodb://localhost:127.0.0.1:27017/packbang";

// MongoDB connection and HTTP startup are handled at the end of this file.

mongoose.connection.on('disconnected', () => {
    console.log('⚠️ MongoDB disconnected');
});

mongoose.connection.on('error', (err) => {
    console.error('❌ MongoDB error:', err);
});


// ==========================================
// SCHEMAS
// ==========================================

// User Schema
const userSchema = new mongoose.Schema({
    id: { type: String, required: true, unique: true },
    username: { type: String, required: true, unique: true },
    password: { type: String, required: true },
    role: { type: String, default: 'user' },
    profile: {
        name: { type: String, default: '' },
        email: { type: String, default: '' },
        phone: { type: String, default: '' },
        address: { type: String, default: '' },
        avatar: { type: String, default: '' },
        isSuperAdmin: { type: Boolean, default: false },
        passwordChanged: { type: Boolean, default: false },
        createdAt: { type: Date, default: Date.now }
    },
    createdAt: { type: Date, default: Date.now }
});
const User = mongoose.model("User", userSchema);
async function hashPassword(password) {
    if (typeof password !== "string" || Buffer.byteLength(password, "utf8") > 72) {
        throw new Error("Password must not exceed 72 UTF-8 bytes");
    }
    return bcrypt.hash(password, 12);
}

async function verifyPasswordAndUpgrade(user, candidate) {
    if (typeof candidate !== "string" || Buffer.byteLength(candidate, "utf8") > 72) {
        return false;
    }

    const stored = user.password || "";

    if (/^\$2[aby]\$\d{2}\$/.test(stored)) {
        return bcrypt.compare(candidate, stored);
    }

    if (stored !== candidate) return false;

    user.password = await hashPassword(candidate);
    await user.save();
    return true;
}

// Product Schema (UPDATED with multiple images, sizes, colors)
const productSchema = new mongoose.Schema({
    id: { type: String, required: true, unique: true },
    name: { type: String, required: true },
    price: { type: Number, required: true },
    originalPrice: { type: Number, default: null },
    imagePath: { type: String, default: '/uploads/default.jpg' },
    images: [{ type: String, default: [] }],
    category: { type: String, default: 'General' },
    stock: {
        type: Number,
        default: 0,
        min: 0
    },
    stockStatus: {
        type: String,
        enum: ['in_stock', 'low_stock', 'out_of_stock'],
        default: 'out_of_stock'
    },
    colors: [{ type: String, default: [] }],
    sizes: [{ type: String, default: [] }],
    // Per size+color stock and pricing
    variants: [{
        color: { type: String, default: '' },
        size: { type: String, default: '' },
        stock: { type: Number, default: 0, min: 0 },
        price: { type: Number, default: 0, min: 0 },
        originalPrice: { type: Number, default: 0, min: 0 }
    }],
    reviews: { type: Number, default: 0 },
    rating: { type: Number, default: 4.8 },
    description: { type: String, default: '' },
    moq: { type: Number, default: 1, min: 1 },
    unit: { type: String, default: 'pcs' },
    sellerId: { type: String, default: null },
    sellerName: { type: String, default: 'PackBang Direct' },
    sellerPhone: { type: String, default: '' },
    sellerBadge: { type: String, default: 'Verified Supplier' },
    sellerRating: { type: Number, default: 4.9 },
    specifications: [{
        key: { type: String },
        value: { type: String }
    }],
    approvalStatus: {
        type: String,
        enum: ['approved', 'pending', 'rejected'],
        default: 'approved'
    },
    isActive: { type: Boolean, default: true },
    rejectionReason: { type: String, default: '' },
    itSupportPercent: { type: Number, default: 1.5 },
    adminCommissionPercent: { type: Number, default: 3.5 },
    totalFeePercent: { type: Number, default: 5.0 },
    approvedAt: { type: Date, default: null },
    approvedBy: { type: String, default: '' },
    createdAt: { type: Date, default: Date.now },
    updatedAt: { type: Date, default: Date.now }
});
const Product = mongoose.model("Product", productSchema);

// Sale Schema
const saleSchema = new mongoose.Schema({
    saleId: { type: String, required: true, unique: true },
    customerName: { type: String, required: true },
    customerEmail: { type: String, default: 'N/A' },
    customerPhone: { type: String, default: 'N/A' },
    customerAddress: { type: String, required: true },
    productName: { type: String, required: true },
    price: { type: Number, required: true },
    quantity: { type: Number, required: true },
    totalAmount: { type: Number, required: true },
    imagePath: { type: String, default: '/uploads/default.jpg' },
    saleDate: { type: Date, default: Date.now },
    status: {
        type: String,
        enum: ['Pending', 'Processing', 'Shipped', 'Delivered', 'Completed', 'Cancelled'],
        default: 'Pending'
    },
    isActiveCart: { type: Boolean, default: false },
    statusHistory: [{
        status: { type: String },
        updatedBy: { type: String },
        updatedByRole: { type: String },
        timestamp: { type: Date, default: Date.now },
        fromStatus: { type: String },
        via: { type: String, default: 'System' }
    }],
    products: [{
        productId: { type: String },
        name: { type: String },
        price: { type: Number },
        quantity: { type: Number },
        total: { type: Number },
        size: { type: String, default: '' },
        color: { type: String, default: '' }
    }],
    lastUpdatedBy: { type: String },
    lastUpdatedByRole: { type: String },
    lastUpdatedAt: { type: Date, default: Date.now },
    // Steadfast Courier tracking (filled in once the order is sent to courier)
    courier: {
        provider: { type: String, default: '' },       // e.g. 'steadfast'
        consignmentId: { type: String, default: '' },
        trackingCode: { type: String, default: '' },
        status: { type: String, default: '' },          // Steadfast's own delivery status
        sentAt: { type: Date }
    }
});
const Sale = mongoose.model("Sale", saleSchema);

// Cart Schema (UPDATED with size and color)
const cartSchema = new mongoose.Schema({
    userId: { type: String, required: true, unique: true },
    items: [{
        id: { type: String, required: true },
        name: { type: String, required: true },
        price: { type: Number, required: true },
        quantity: { type: Number, required: true, min: 1 },
        imagePath: { type: String, default: '' },
        size: { type: String, default: '' },
        color: { type: String, default: '' }
    }],
    updatedAt: { type: Date, default: Date.now }
});
const Cart = mongoose.model("Cart", cartSchema);

// Guest Cart Schema (UPDATED with size and color)
const guestCartSchema = new mongoose.Schema({
    guestSessionId: { type: String, required: true, unique: true },
    items: [{
        id: { type: String, required: true },
        name: { type: String, required: true },
        price: { type: Number, required: true },
        quantity: { type: Number, required: true, min: 1 },
        imagePath: { type: String, default: '' },
        size: { type: String, default: '' },
        color: { type: String, default: '' }
    }],
    updatedAt: { type: Date, default: Date.now }
});
const GuestCart = mongoose.model("GuestCart", guestCartSchema);



// ==========================================
// CLOUDINARY CONFIGURATION
// ==========================================
console.log('☁️ Configuring Cloudinary...');

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET
});

// Cloudinary Storage for Products (Multiple Images)
const productStorage = new CloudinaryStorage({
  cloudinary: cloudinary,
  params: {
    folder: 'bagnest_products',
    allowed_formats: ['jpg', 'png', 'jpeg', 'webp', 'gif'],
    transformation: [{ width: 500, height: 500, crop: 'limit' }]
  },
});

// Cloudinary Storage for Profile Avatars
const avatarStorage = new CloudinaryStorage({
  cloudinary: cloudinary,
  params: {
    folder: 'bagnest_avatars',
    allowed_formats: ['jpg', 'png', 'jpeg', 'webp'],
    transformation: [{ width: 200, height: 200, crop: 'thumb', gravity: 'face' }]
  },
});

// Multer Upload (Multiple Products Images)
const uploadMultiple = multer({
  storage: productStorage,
  limits: { fileSize: 5 * 1024 * 1024 } // 5MB limit
}).array('productImages', 5); // Max 5 images

// Multer Upload (Single Product Image - for backward compatibility)
const uploadSingle = multer({
  storage: productStorage,
  limits: { fileSize: 5 * 1024 * 1024 }
}).single('newProductImage');

// Multer Upload (Avatar)
const avatarUpload = multer({
  storage: avatarStorage,
  limits: { fileSize: 2 * 1024 * 1024 } // 2MB limit
});

// Category Storage for Cloudinary
const categoryStorage = new CloudinaryStorage({
  cloudinary: cloudinary,
  params: {
    folder: 'bagnest_categories',
    allowed_formats: ['jpg', 'png', 'jpeg', 'webp', 'gif'],
    transformation: [{ width: 300, height: 300, crop: 'fill' }] // গোল ছবির জন্য স্কয়ার
  },
});
const uploadCategoryImage = multer({ storage: categoryStorage }).single('categoryImage');
// MIDDLEWARE

app.use(express.static(path.join(__dirname, "public")));
app.set("view engine", "ejs");
app.set("views", path.join(__dirname, "views"));

app.use("/testimg", express.static(path.join(__dirname, "testimg")));
app.use("/uploads", express.static(path.join(__dirname, "uploads")));

// Fallback for default product image (guarantees 200 OK on production and local)
app.get(["/uploads/default.jpg", "/default.jpg"], (req, res) => {
    const candidates = [
        path.join(__dirname, "uploads", "default.jpg"),
        path.join(__dirname, "public", "uploads", "default.jpg"),
        path.join(__dirname, "public", "images", "default.jpg")
    ];
    for (const filePath of candidates) {
        if (fs.existsSync(filePath)) {
            return res.sendFile(filePath);
        }
    }
    res.setHeader("Content-Type", "image/svg+xml");
    res.send(`<svg xmlns="http://www.w3.org/2000/svg" width="300" height="300" viewBox="0 0 300 300">
        <rect width="300" height="300" fill="#F8FAFC" rx="16" stroke="#E2E8F0" stroke-width="2"/>
        <text x="50%" y="46%" dominant-baseline="middle" text-anchor="middle" font-size="80">📦</text>
        <text x="50%" y="78%" dominant-baseline="middle" text-anchor="middle" font-family="system-ui, -apple-system, sans-serif" font-size="16" font-weight="700" fill="#64748B">PackBang Packaging</text>
    </svg>`);
});


app.use(cors({
    origin: function (origin, callback) {
        if (!origin) return callback(null, true);
        const isAllowed =
            origin.includes('localhost') ||
            origin.includes('127.0.0.1') ||
            /^https?:\/\/([a-z0-9-]+\.)?packbang\.com$/i.test(origin) ||
            /^https?:\/\/.*\.onrender\.com$/i.test(origin);
        callback(null, true);
    },
    credentials: true
}));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());

// ==========================================
// BANNER STORAGE (PackBang)
// ==========================================
const bannerStorage = new CloudinaryStorage({
    cloudinary: cloudinary,
    params: {
        folder: 'packbang_banners',
        allowed_formats: ['jpg', 'png', 'jpeg', 'webp'],
        transformation: [{ width: 1400, height: 400, crop: 'fill', gravity: 'center' }]
    },
});

const uploadBanner = multer({
    storage: bannerStorage,
    limits: { fileSize: 5 * 1024 * 1024 } // 5MB per file
}).array('bannerImages', 10);

// ==========================================
// EXPRESS SESSION CONFIGURATION
// ==========================================
const isProduction = process.env.NODE_ENV === 'production';
console.log('🔒 Session config - Production mode:', isProduction);


app.set('trust proxy', 1);
app.use(session({
    secret: process.env.SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    store: MongoStore.create({
        mongoUrl: MONGODB_URI,
        ttl: 14 * 24 * 60 * 60,
        autoRemove: 'native'
    }),
    cookie: {
        secure: isProduction ? true : false,
        maxAge: 24 * 60 * 60 * 1000,
        sameSite: 'lax',
        httpOnly: true
    },
    name: 'bagnest.sid'
}));

// Cache control headers
app.use((req, res, next) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  next();
});

app.use(async (req, res, next) => {
  if (!req.session.user) {
    if (!req.cookies.guest_session_id) {
      const guestId = uuidv4();
      res.cookie('guest_session_id', guestId, {
        maxAge: 30 * 24 * 60 * 60 * 1000,
        httpOnly: true
      });
      req.guestSessionId = guestId;
    } else {
      req.guestSessionId = req.cookies.guest_session_id;
    }
  } else {
    req.guestSessionId = null;
  }
  next();
});

app.use((req, res, next) => {
  res.locals.user = req.session.user || null;
  res.locals.isGuest = !req.session.user;
  next();
});


// HELPER FUNCTIONS

//--------route--------------------------------
// ============================================
// app.js

app.get("/copy", (req, res) => {
    res.render("copy-page", {
        user: req.session.user || null,
        isGuest: !req.session.user
    });
});

// ============================================

// User functions
async function getUserByUsername(username) {
    return await User.findOne({ username: { $regex: new RegExp(`^${username.trim()}$`, "i") } });
}

async function createUser(userData) {
    const user = new User(userData);
    return await user.save();
}

// Product functions
// ---- Variant (size+color) stock helpers ----
function computeStockStatus(stock) {
    if (stock <= 0) return 'out_of_stock';
    if (stock <= 5) return 'low_stock';
    return 'in_stock';
}

// Sum of all variant stocks. If a product has no variants, returns null
// so callers know to fall back to the flat `stock` field instead.
function totalStockFromVariants(variants) {
    if (!variants || variants.length === 0) return null;
    return variants.reduce((sum, v) => sum + (parseInt(v.stock) || 0), 0);
}

// Finds the variant matching a given size/color pair. Empty string matches
// products that only vary by size (color: '') or only by color (size: '').
function findVariant(product, size, color) {
    if (!product.variants || product.variants.length === 0) return null;
    return product.variants.find(v =>
        (v.size || '') === (size || '') && (v.color || '') === (color || '')
    ) || null;
}

// Returns how many units are available for a specific size/color pick.
// Falls back to the flat product.stock when the product has no variants.
function getAvailableStock(product, size, color) {
    const variant = findVariant(product, size, color);
    if (variant) return variant.stock;
    if (product.variants && product.variants.length > 0) return 0; // has variants but this combo doesn't exist
    return product.stock || 0;
}

// Returns the effective selling price for a specific size/color pick.
// A variant only overrides the base price when its own price is > 0.
function getVariantPrice(product, size, color) {
    const variant = findVariant(product, size, color);
    if (variant && variant.price > 0) return variant.price;
    return product.price;
}

function getVariantOriginalPrice(product, size, color) {
    const variant = findVariant(product, size, color);
    if (variant && variant.originalPrice > 0) return variant.originalPrice;
    return product.originalPrice || null;
}

async function getAllProducts() {
    return await Product.find({ isActive: true });
}

async function getProductById(id) {
    return await Product.findOne({ id: id });
}

async function createProduct(productData) {
    const product = new Product(productData);
    return await product.save();
}

async function updateProduct(id, data) {
    return await Product.findOneAndUpdate({ id: id }, data, { new: true });
}

async function deleteProduct(id) {
    return await Product.deleteOne({ id: id });
}

// Sale functions
async function getAllSales() {
    return await Sale.find({}).sort({ saleDate: -1 });
}

async function getSaleById(saleId) {
    return await Sale.findOne({ saleId: saleId });
}

async function createSale(saleData) {
    const sale = new Sale(saleData);
    return await sale.save();
}

async function createMultipleSales(salesData) {
    return await Sale.insertMany(salesData);
}

async function updateSaleStatus(saleId, status, updatedBy, updatedByRole) {
    const sale = await Sale.findOne({ saleId: saleId });
    if (!sale) return null;

    const oldStatus = sale.status || 'Pending';
    sale.status = status;
    sale.statusHistory.push({
        status: status,
        updatedBy: updatedBy,
        updatedByRole: updatedByRole,
        timestamp: new Date(),
        fromStatus: oldStatus
    });
    sale.lastUpdatedBy = updatedBy;
    sale.lastUpdatedByRole = updatedByRole;
    sale.lastUpdatedAt = new Date();
    return await sale.save();
}

// Cart functions
async function getUserCart(userId) {
    return await Cart.findOne({ userId: userId });
}

async function saveUserCart(userId, items) {
    const existing = await Cart.findOne({ userId: userId });
    if (existing) {
        existing.items = items;
        existing.updatedAt = new Date();
        return await existing.save();
    } else {
        const cart = new Cart({ userId, items });
        return await cart.save();
    }
}

async function deleteUserCart(userId) {
    return await Cart.deleteOne({ userId: userId });
}

// Guest Cart functions
async function getGuestCart(guestSessionId) {
    if (!guestSessionId) {
        console.log("⚠️ No guestSessionId provided for get");
        return null;
    }
    const cart = await GuestCart.findOne({ guestSessionId: guestSessionId });
    console.log(`🔍 Guest cart for ${guestSessionId}:`, cart ? cart.items.length : 0, "items");
    return cart;
}

async function saveGuestCart(guestSessionId, items) {
    if (!guestSessionId) {
        console.log("⚠️ No guestSessionId provided for save");
        return null;
    }
    console.log(`💾 Saving guest cart for ${guestSessionId}:`, items.length, "items");

    const existing = await GuestCart.findOne({ guestSessionId: guestSessionId });
    if (existing) {
        existing.items = items;
        existing.updatedAt = new Date();
        return await existing.save();
    } else {
        const cart = new GuestCart({ guestSessionId, items });
        return await cart.save();
    }
}

async function deleteGuestCart(guestSessionId) {
    if (!guestSessionId) {
        console.log("⚠️ No guestSessionId provided for delete");
        return null;
    }
    console.log(`🗑️ Deleting guest cart for ${guestSessionId}`);
    return await GuestCart.deleteOne({ guestSessionId: guestSessionId });
}

// Active Order functions
async function createOrUpdateActiveOrder(user, cartItems) {
    const userEmail = user.profile?.email || user.username;

    await Sale.deleteMany({
        isActiveCart: true,
        customerEmail: userEmail
    });

    if (cartItems.length > 0) {
        const totalAmount = cartItems.reduce((sum, item) => sum + item.price * item.quantity, 0);
        const productNames = cartItems.map(item => `${item.name} (${item.quantity}x)`).join(', ');

        const activeOrder = {
            saleId: "ACTIVE-" + Date.now(),
            customerName: user.profile?.name || user.username,
            customerEmail: userEmail,
            customerPhone: user.profile?.phone || '',
            customerAddress: 'Cart',
            productName: productNames,
            price: totalAmount / cartItems.reduce((sum, item) => sum + item.quantity, 0),
            quantity: cartItems.reduce((sum, item) => sum + item.quantity, 0),
            totalAmount: totalAmount,
            imagePath: '/uploads/default.jpg',
            saleDate: new Date(),
            status: 'Pending',
            isActiveCart: true,
            statusHistory: [{
                status: 'Pending',
                updatedBy: user.username,
                updatedByRole: user.role || 'user',
                timestamp: new Date()
            }],
            products: cartItems
        };

        const sale = new Sale(activeOrder);
        await sale.save();
    }
}

// Cart load helper function
async function loadUserCart(req, user) {
    try {
        const userCart = await getUserCart(user.id);
        if (userCart && userCart.items.length > 0) {
            req.session.cart = userCart.items;
            console.log("📦 User cart loaded:", userCart.items.length, "items");
        } else {
            req.session.cart = [];
        }

        const guestSessionId = req.cookies.guest_session_id;
        if (guestSessionId) {
            const guestCart = await getGuestCart(guestSessionId);
            if (guestCart && guestCart.items.length > 0) {
                console.log("🔄 Merging guest cart:", guestCart.items.length, "items");

                guestCart.items.forEach(guestItem => {
                    const existingItem = req.session.cart.find(
                        item => item.id === guestItem.id
                    );
                    if (existingItem) {
                        existingItem.quantity += guestItem.quantity;
                    } else {
                        req.session.cart.push({
                            id: guestItem.id,
                            name: guestItem.name,
                            price: guestItem.price || 0,
                            quantity: guestItem.quantity || 1,
                            imagePath: guestItem.imagePath || '/uploads/default.jpg',
                            size: guestItem.size || '',
                            color: guestItem.color || ''
                        });
                    }
                });

                await deleteGuestCart(guestSessionId);
                // Note: cannot clear cookie here (no res reference); cookie will expire naturally

                if (req.session.cart.length > 0) {
                    await saveUserCart(user.id, req.session.cart);
                    console.log("✅ Merged cart saved:", req.session.cart.length, "items");
                }
            }
        }
    } catch (err) {
        console.error('❌ Error loading cart:', err);
    }
}

// ENSURE SUPER ADMIN
async function ensureSuperAdmin() {
    try {
        console.log('🔐 Checking for Super Admin...');
        const superAdmin = await User.findOne({ username: 'superadmin' });

        if (!superAdmin) {
            console.log('🔐 No Super Admin found. Creating...');

            const superAdminPassword = process.env.SUPER_ADMIN_PASSWORD;

            if (!superAdminPassword) {
                console.error('❌ SUPER_ADMIN_PASSWORD not found in environment!');
                throw new Error('SUPER_ADMIN_PASSWORD is required to initialize Super Admin');
            }

            console.log('✅ SUPER_ADMIN_PASSWORD found in environment');

            const newSuperAdmin = new User({
                id: "USR-SUPER-ADMIN-" + Date.now(),
                username: "superadmin",
                password: await hashPassword(superAdminPassword),
                role: "admin",
                profile: {
                    name: "Super Admin",
                    email: "superadmin@bagnest.com",
                    phone: "+880 1234 567890",
                    address: "System Admin",
                    isSuperAdmin: true,
                    passwordChanged: false,
                    createdAt: new Date()
                }
            });

            await newSuperAdmin.save();
            console.log('✅ Super Admin created successfully!');
            console.log('📧 Username: superadmin');
            console.log('🔑 Password: From environment variables');
        } else {
            console.log('✅ Super Admin already exists');
            console.log('📧 Username: superadmin');
        }
    } catch (error) {
        console.error('❌ Error creating Super Admin:', error.message);
        throw error;
    }


}
// AUTH MIDDLEWARE

const requireSuperAdmin = (req, res, next) => {
    if (req.session && req.session.user) {
        const isSuperAdmin = req.session.user.username === 'superadmin' ||
                            req.session.user.profile?.isSuperAdmin === true;
        if (isSuperAdmin) {
            return next();
        }
    }
    res.status(403).send("Access Denied: Super Admin only.");
};

const requireAuth = (req, res, next) => {
  if (req.session && req.session.user) {
    return next();
  }
  res.redirect("/login");
};

const requireAdmin = (req, res, next) => {
  if (req.session && req.session.user) {
    const role = req.session.user.role;
    const username = req.session.user.username.toLowerCase();
    if (role === "admin" || username === "admin" || req.session.user.profile?.isSuperAdmin === true) {
      return next();
    }
  }
  res
    .status(403)
    .send(
      "Access Denied: Administrative permissions are required to view this dashboard ledger.",
    );
};

const requireCashierOrAdmin = (req, res, next) => {
  if (req.session && req.session.user) {
    const role = req.session.user.role;
    const username = req.session.user.username.toLowerCase();
    if (role === "admin" || role === "authorized_cashier" || username === "admin" || req.session.user.profile?.isSuperAdmin === true) {
      return next();
    }
  }
  res.status(403).send("Access Denied: Cashier or Admin permissions required.");
};



// BROADCAST FUNCTION

let lastBroadcastTime = 0;
const BROADCAST_THROTTLE = 300;

const broadcastRefresh = (data = {}) => {
    const now = Date.now();
    if (now - lastBroadcastTime < BROADCAST_THROTTLE) {
        console.log('⏳ Broadcast throttled');
        return;
    }
    lastBroadcastTime = now;

    const message = JSON.stringify({
        type: "REFRESH_DATA",
        timestamp: new Date().toISOString(),
        ...data
    });

    let activeClients = 0;
    wss.clients.forEach((client) => {
        if (client.readyState === 1) {
            client.send(message);
            activeClients++;
        }
    });

    if (activeClients > 0) {
        console.log(`📡 Broadcast sent to ${activeClients} active clients`);
    }
};


// ==========================================
// ROUTES
// ==========================================

// ---------- HEALTH CHECK ----------
app.get("/healthz", (req, res) => {
    const connected = mongoose.connection.readyState === 1;
    return res.status(connected ? 200 : 503).json({
        status: connected ? "ok" : "unavailable",
        database: connected ? "connected" : "disconnected"
    });
});

// ---------- TEST ROUTES ----------
app.get("/test-db", async (req, res) => {
    if (process.env.NODE_ENV === "production") {
        return res.sendStatus(404);
    }
    try {
        const userCount = await User.countDocuments();
        const users = await User.find({}, { password: 0 });

        res.json({
            success: true,
            database: 'Connected',
            userCount: userCount,
            users: users,
            environment: process.env.NODE_ENV,
            mongodb_uri_exists: !!process.env.MONGODB_URI
        });
    } catch (err) {
        res.json({
            success: false,
            error: err.message,
            stack: err.stack
        });
    }
});

app.get("/test-session", (req, res) => {
    res.json({
        sessionID: req.session?.id || 'No session',
        user: req.session?.user || null,
        isLoggedIn: !!req.session?.user
    });
});

// ---------- REGISTER ----------
app.get("/register", (req, res) => {
  res.render("register", { error: null, success: null });
});

app.post("/register", async (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) {
    return res.render("register", {
      error: "All profile input parameters are required.",
      success: null,
    });
  }

  try {
    const userExists = await getUserByUsername(username);
    if (userExists) {
      return res.render("register", {
        error: "Username is already registered.",
        success: null,
      });
    }

    const reservedUsernames = ['admin', 'superadmin'];
    if (reservedUsernames.includes(username.trim().toLowerCase())) {
      return res.render("register", {
        error: "This username is reserved for system administrators. Please choose a different username.",
        success: null,
      });
    }

    const assignedRole = "user";

    const newUser = {
      id: "USR-" + Date.now(),
      username: username.trim(),
      password: await hashPassword(password),
      role: assignedRole,
      profile: {
        name: username.trim(),
        email: "",
        phone: "",
        address: "",
        createdAt: new Date()
      }
    };

    await createUser(newUser);

    return res.render("register", {
      error: null,
      success: "Account registered successfully! You can now log in.",
    });
  } catch (err) {
    console.error("Registration error:", err);
    return res.render("register", {
      error: "Database error. Please try again.",
      success: null,
    });
  }
});

// ==========================================
// LOGIN
// ==========================================
app.get("/login", (req, res) => {
    console.log('🔐 GET /login called');
    const redirect = req.query.redirect || null;
    res.render("login", {
        error: null,
        message: req.query.message || null,
        redirect: redirect
    });
});

app.post("/login", async (req, res) => {
    console.log('========================================');
    console.log('🔐 POST /login called');
    console.log('========================================');

    const { username, password, redirect } = req.body;

    console.log('📝 Username received:', username);
    console.log('📝 Password received:', password ? '***' : 'empty');

    if (!username || !password) {
        console.log('❌ Missing username or password');
        return res.render("login", {
            error: "Username and password are required.",
            message: null,
            redirect: redirect || null
        });
    }

    try {
        console.log('🔍 Searching for user in database...');
        const matchingUser = await User.findOne({
            username: { $regex: new RegExp(`^${username.trim()}$`, "i") }
        });

        if (!matchingUser) {
            console.log('❌ No user found with username:', username);
            return res.render("login", {
                error: "Invalid Username or Password.",
                message: null,
                redirect: redirect || null
            });
        }

        console.log('✅ User found:', matchingUser.username);


        if (!(await verifyPasswordAndUpgrade(matchingUser, password))) {
            console.log('❌ Password mismatch for:', matchingUser.username);
            return res.render("login", {
                error: "Invalid Username or Password.",
                message: null,
                redirect: redirect || null
            });
        }

        console.log('✅ Password matched!');

        const isSuperAdmin = matchingUser.username === 'superadmin' ||
                           (matchingUser.profile && matchingUser.profile.isSuperAdmin === true);

        req.session.user = {
            id: matchingUser.id,
            username: matchingUser.username,
            role: matchingUser.role || "user",
            loginTime: new Date(),
            profile: matchingUser.profile || {},
            isSuperAdmin: isSuperAdmin
        };

        console.log('👤 Session user set:', req.session.user.username);
        console.log('🔑 Session ID:', req.session.id);

        req.session.save((err) => {
            if (err) {
                console.error('❌ Session save error:', err);
                return res.render("login", {
                    error: "Session error. Please try again.",
                    message: null,
                    redirect: redirect || null
                });
            }

            console.log('✅ Session saved successfully');

            let redirectUrl = redirect || "/";
            if (isSuperAdmin) {
                redirectUrl = "/superadmin/dashboard";
            }

            console.log('➡️ Redirecting to:', redirectUrl);
            return res.redirect(redirectUrl);
        });

    } catch (err) {
        console.error('❌ Login error:', err);
        console.error('❌ Error stack:', err.stack);
        return res.render("login", {
            error: "Database error. Please try again.",
            message: null,
            redirect: redirect || null
        });
    }
});

// ---------- LOGOUT ----------
app.get("/logout", async (req, res) => {
  if (req.session.user && req.session.cart) {
    await saveUserCart(req.session.user.id, req.session.cart);
  }

  req.session.destroy((err) => {
    if (err) console.error("Error destroying terminal session map:", err);
    res.redirect("/login");
  });
});

// ---------- HOME ----------
app.get("/", async (req, res) => {
  try {
    // 🔥 ক্যাটাগরি ফিল্টার লজিক
    const { category } = req.query;

    let products;
    if (category && category !== 'all') {
        products = await Product.find({ isActive: true, category: category });
    } else {
        products = await getAllProducts();
    }

    // 🔥 হেডার ড্রপডাউনে সাব-ক্যাটাগরি সহ (Tree) ক্যাটাগরি লোড
    const allCats = await Category.find().sort({ order: 1 });
    const parentCategories = allCats.filter(c => !c.parentId);
    const childCategories = allCats.filter(c => c.parentId);

    const categoryTree = parentCategories.map(parent => ({
        ...parent.toObject(),
        children: childCategories.filter(child => child.parentId.toString() === parent._id.toString())
    }));

    let cartCount = 0;
    if (req.session.user) {
      const userCart = req.session.cart || [];
      cartCount = userCart.reduce((sum, item) => sum + item.quantity, 0);
    } else {
      const guestCart = await getGuestCart(req.guestSessionId);
      if (guestCart) {
        cartCount = guestCart.items.reduce((sum, item) => sum + item.quantity, 0);
      }
    }

    // ✅ PackBang Banners
const banners = await Banner.find({ isActive: true }).sort({ order: 1 });


    const specialOffers = [
      {
    title: "Bulk Order Discount",
    description: "Get 10% off on orders above 500 pieces.",
    badge: "Hot Deal",
  },
  {
    title: "Free Delivery Promo",
    description: "Free home delivery inside Dhaka on orders above 1000 BDT.",
    badge: "Limited Time",
  },
    ];

    res.render("home", {
      banners: banners,
      products: products,
      offers: specialOffers, //
      cartCount: cartCount,
      user: req.session.user || null,
      isGuest: !req.session.user,
      categories: categoryTree,
      currentCategory: category || null
    });
  } catch (err) {
    console.error("Home error:", err);
    res.status(500).send("Internal server error");
  }
});

// ---------- CART PAGE ----------
app.get("/cart", async (req, res) => {
  try {
    const products = await getAllProducts();
    const categories = await Category.find().sort({ order: 1 }); // 🔥 যোগ করা হয়েছে

    let userCart = [];
    let cartTotal = 0;

    if (req.session.user) {
      userCart = req.session.cart || [];
      if (userCart.length === 0) {
        const dbCart = await getUserCart(req.session.user.id);
        if (dbCart && dbCart.items.length > 0) {
          userCart = dbCart.items;
          req.session.cart = userCart;
        }
      }
      cartTotal = userCart.reduce((sum, item) => sum + (item.price || 0) * (item.quantity || 0), 0);
    } else {
      const guestCart = await getGuestCart(req.guestSessionId);
      if (guestCart) {
        userCart = guestCart.items;
        cartTotal = userCart.reduce((sum, item) => sum + (item.price || 0) * (item.quantity || 0), 0);
      }
    }

    console.log("📦 Cart items:", userCart.length);
    console.log("💰 Cart total:", cartTotal);

    res.render("cart", {
      products: products,
      cart: userCart,
      cartTotal: cartTotal.toFixed(2),
      user: req.session.user,
      isGuest: !req.session.user,
      categories: categories, // 🔥 যোগ করা হয়েছে
      currentCategory: null
    });
  } catch (err) {
    console.error("Cart error:", err);
    res.status(500).send("Internal server error");
  }
});

// ---------- MY ORDERS ----------
app.get("/my-orders", requireAuth, async (req, res) => {
  try {
    const userEmail = req.session.user.profile?.email || req.session.user.username;
    const categories = await Category.find().sort({ order: 1 }); // 🔥 যোগ করা হয়েছে

    const userOrders = await Sale.find({
      $or: [
        { customerEmail: userEmail },
        { customerName: { $regex: new RegExp(`^${req.session.user.username}$`, "i") } }
      ],
      saleId: { $regex: /^SALE-/ },
      isActiveCart: { $ne: true }
    }).sort({ saleDate: -1 });

    const totalOrders = userOrders.length;
    const totalAmount = userOrders.reduce((sum, order) => sum + (order.totalAmount || 0), 0);
    const averageAmount = totalOrders > 0 ? (totalAmount / totalOrders).toFixed(2) : '0.00';
    const pendingCount = userOrders.filter(o => (o.status || 'Pending').toLowerCase() === 'pending').length;

    res.render("my-orders", {
      user: req.session.user,
      orders: userOrders,
      orderCount: totalOrders,
      totalAmount: totalAmount.toFixed(2),
      averageAmount: averageAmount,
      pendingCount: pendingCount,
      categories: categories, // 🔥 যোগ করা হয়েছে
      currentCategory: null
    });
  } catch (err) {
    console.error("My orders error:", err);
    res.status(500).send("Internal server error");
  }
});

// ---------- TERMINAL ----------
app.get("/terminal", requireCashierOrAdmin, async (req, res) => {
  try {
    const products = await getAllProducts();
    const categories = await Category.find().sort({ order: 1 }); // 🔥 যোগ করা হয়েছে

    let userCart = req.session.cart || [];

    if (userCart.length === 0 && req.session.user) {
      const dbCart = await getUserCart(req.session.user.id);
      if (dbCart && dbCart.items.length > 0) {
        userCart = dbCart.items;
        req.session.cart = userCart;
      }
    }

    const cartTotal = userCart.reduce(
      (sum, item) => sum + item.price * item.quantity,
      0,
    );

    res.render("dashboard", {
      products: products,
      cart: userCart,
      cartTotal: cartTotal.toFixed(2),
      user: req.session.user,
      categories: categories, // 🔥 যোগ করা হয়েছে
      currentCategory: null
    });
  } catch (err) {
    console.error("Terminal error:", err);
    res.status(500).send("Internal server error");
  }
});

// ==========================================
// CUSTOM ORDER SCHEMA
// ==========================================
const customOrderSchema = new mongoose.Schema({
    id: { type: String, required: true, unique: true },
    customerId: { type: String, required: true },
    customerName: { type: String, required: true },
    customerEmail: { type: String, required: true },
    customerPhone: { type: String, default: '' },
    title: { type: String, required: true },
    description: { type: String, required: true },
    images: [{ type: String, default: [] }],
    budget: { type: Number, default: 0 },
    quantity: { type: Number, default: 1 },
    unit: { type: String, default: 'KG' },
    unitPrice: { type: Number, default: 0 },
    termsAccepted: { type: Boolean, default: true },
    deadline: { type: Date, default: null },
    status: {
        type: String,
        enum: ['pending', 'approved', 'rejected', 'assigned', 'in_progress', 'seller_completed', 'received', 'completed', 'cancelled'],
        default: 'pending'
    },
    adminNotes: { type: String, default: '' },
    assignedSellerId: { type: String, default: null },
    assignedSellerName: { type: String, default: null },
    agreedPrice: { type: Number, default: 0 },
    paymentStatus: {
        type: String,
        enum: ['unpaid', 'pending', 'paid_to_admin', 'refunded'],
        default: 'unpaid'
    },
    escrowAmount: { type: Number, default: 0 },
    paymentMethod: { type: String, default: '' },
    paymentTransactionId: { type: String, default: '' },
    paidAt: { type: Date, default: null },
    sellerCompletedAt: { type: Date, default: null },
    customerConfirmedReceived: { type: Boolean, default: false },
    customerConfirmedAt: { type: Date, default: null },
    adminCommissionPercent: { type: Number, default: 5 },
    adminCommissionAmount: { type: Number, default: 0 },
    adminFeePercent: { type: Number, default: 5 },
    adminFeeAmount: { type: Number, default: 0 },
    grandTotal: { type: Number, default: 0 },
    sellerPayoutAmount: { type: Number, default: 0 },
    payoutStatus: {
        type: String,
        enum: ['pending', 'eligible', 'paid', 'withheld'],
        default: 'pending'
    },
    payoutTransactionId: { type: String, default: '' },
    payoutAt: { type: Date, default: null },
    bids: [{
        sellerId: { type: String, required: true },
        sellerPhone: { type: String, default: '' },
        sellerName: { type: String, required: true },
        amount: { type: Number, required: true },
        unitPrice: { type: Number, default: 0 },
        totalAmount: { type: Number, default: 0 },
        deliveryTime: { type: String, default: '' },
        note: { type: String, default: '' },
        termsAccepted: { type: Boolean, default: true },
        status: {
            type: String,
            enum: ['pending', 'accepted', 'rejected'],
            default: 'pending'
        },
        createdAt: { type: Date, default: Date.now }
    }],
    selectedBidId: { type: String, default: null },
    messages: [{
        senderId: { type: String, required: true },
        senderName: { type: String, required: true },
        senderRole: { type: String, enum: ['customer', 'seller', 'admin'], default: 'customer' },
        sellerId: { type: String },
        text: { type: String, required: true },
        createdAt: { type: Date, default: Date.now }
    }],
    rating: { type: Number, default: null },
    ratingComment: { type: String, default: '' },
    ratedAt: { type: Date, default: null },
    createdAt: { type: Date, default: Date.now },
    updatedAt: { type: Date, default: Date.now }
});
const CustomOrder = mongoose.model("CustomOrder", customOrderSchema);

// ---------- TERMS & CONDITIONS SCHEMA ----------
const termsSchema = new mongoose.Schema({
    key: { type: String, default: 'custom_order_terms', unique: true },
    title: { type: String, default: 'Custom Packaging Order Terms and Conditions' },
    content: { type: String, required: true },
    lastUpdatedBy: { type: String, default: 'Admin' },
    updatedAt: { type: Date, default: Date.now }
});
const TermsCondition = mongoose.model("TermsCondition", termsSchema);

async function getOrCreateTerms(type = 'customer') {
    const isSeller = type === 'seller' || type === 'seller_terms';
    const key = isSeller ? 'seller_terms' : 'custom_order_terms';
    let terms = await TermsCondition.findOne({ key: key });

    if (!terms) {
        if (isSeller) {
            const defaultSellerTerms = `1. Binding Quotations & Manufacturing Commitments:
All wholesale bids, factory unit rates, and delivery lead times submitted on the PackBang Seller Portal are legally binding once accepted by the buyer or approved by platform administration. Sellers may not retroactively increase quoted rates, scale back agreed quantities, or revoke bids following acceptance.

2. Material Specifications & Industrial Quality Standards:
The seller guarantees that all packaging materials (paper grammage/GSM, plastic microns, corrugated flute type, ply count, printing plates/cylinders, ink adhesion, and tensile resistance) strictly conform to the approved buyer specifications and pre-production proofs. Substituting inferior or substandard raw materials without prior written consent constitutes a material breach and grounds for contract cancellation.

3. Production Tolerances & Defect Allowances:
Standard packaging manufacturing tolerances apply across production runs (dimensions +/- 3mm to 5mm; GSM / thickness +/- 5%; finished batch count variation strictly within +/- 5%). Consignments with defects or dimensional variations exceeding allowable tolerance thresholds require prompt factory replacement at the manufacturer's expense.

4. Turnaround Timelines & Dispatch Deadlines:
Sellers must manufacture, quality-inspect, and hand over consignments to logistics within the agreed delivery schedule (e.g. 3-7 business days from proof approval). In the event of unforeseen machine breakdowns or force majeure, the seller must formally notify platform support in writing within 24 hours. Unexcused production delays exceeding 72 hours may incur late delivery penalty deductions.

5. Strict Anti-Disintermediation & Platform Integrity:
PackBang provides secure escrow payment protection and buyer matching. Sellers are strictly prohibited from soliciting buyers for off-platform communication (sharing personal phone numbers, WhatsApp, email addresses) or transacting outside the platform. Any attempt to bypass platform escrow will trigger immediate account suspension, permanent blacklist, and forfeiture of pending payouts.

6. Inspection, Escrow Clearance & Payout Terms:
Buyer payments are securely held in PackBang Escrow. Payouts (net of standard platform marketplace commission) are released directly to the seller's verified payout account within 24 to 48 hours of successful shipment delivery and buyer/QC inspection clearance.

7. Defective Batches & Dispute Resolution:
If delivered goods fail quality inspection due to printing defects, incorrect sizing, or material flaws, PackBang dispute arbitration will investigate. The seller agrees to either produce a replacement batch within 5 business days or allow an escrow refund deduction corresponding to the defective percentage.`;

            terms = new TermsCondition({
                key: 'seller_terms',
                title: 'Seller & Packaging Manufacturer Terms and Conditions',
                content: defaultSellerTerms,
                lastUpdatedBy: 'System Default',
                updatedAt: new Date()
            });
            await terms.save();
        } else {
            const defaultCustomerTerms = `1. Custom Specifications & Proof Approval:
All customized packaging orders (dimensions, GSM, printing plates, cylinder engravings, color codes) require digital proof confirmation before mass manufacturing commences. Once digital proof or pre-production sample is approved by the client, production will proceed strictly according to approved specifications.

2. Manufacturing Tolerance & Wastage:
In industrial packaging production, standard manufacturing tolerances apply (dimensions +/- 3mm to 5mm; thickness/GSM +/- 5%; quantity variation +/- 5% to 10% depending on raw material roll runs). Final invoice and delivery will reflect verified delivered count.

3. Pricing & Budget Estimates:
Unit budgets (per KG, per Meter, per Pcs) submitted by buyers serve as initial benchmark targets for bidding suppliers. The final agreed price is finalized upon bid acceptance and binding contract confirmation.

4. Payment, Escrow & Advance Deposit:
Custom manufacturing requires committed raw materials. Work begins following standard platform advance deposit or verified escrow clearance. Remaining balance is due prior to factory dispatch or COD as contractually agreed.

5. Lead Times & Dispatch:
Estimated manufacturing lead times (typically 7 to 21 working days depending on quantity and printing complexity) commence only after proof approval and advance deposit verification. Factory dispatch delays caused by natural force majeure or client specification revisions will be notified in writing.

6. Quality Inspection & Dispute Resolution:
Merchants and buyers must inspect shipments upon arrival. Any defect reports or manufacturing discrepancies must be submitted within 48 hours of delivery accompanied by photographic proof for arbitration.`;

            terms = new TermsCondition({
                key: 'custom_order_terms',
                title: 'Customer Packaging Order Terms and Conditions',
                content: defaultCustomerTerms,
                lastUpdatedBy: 'System Default',
                updatedAt: new Date()
            });
            await terms.save();
        }
    }
    return terms;
}
// ==========================================
// ANTI-DISINTERMEDIATION MESSAGE FILTER (SECURE IN-APP MESSAGING)
// Strictly blocks personal phone numbers, emails, external chat, and off-site deals
// ==========================================
function validateDisintermediation(rawText) {
    if (!rawText || typeof rawText !== 'string' || !rawText.trim()) {
        return { allowed: false, reason: "Message text cannot be empty." };
    }
    const text = rawText.trim();

    // 1. Email detection (standard & obfuscated like name at gmail dot com)
    const emailRegex = /([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+.[a-zA-Z]{2,})|(\b[a-zA-Z0-9._%+-]+\s*(at|@|\[at\]|\(at\))\s*[a-zA-Z0-9.-]+\s*(dot|\.|\(dot\)|\bcom\b|\bnet\b))/i;
    if (emailRegex.test(text)) {
        return {
            allowed: false,
            reason: "Sharing email addresses is strictly prohibited to protect your transactions and warranty on PackBang."
        };
    }

    // 2. Phone number detection (converts Bengali numerals to English digits)
    const bengaliDigits = {'০':'0','১':'1','২':'2','৩':'3','৪':'4','৫':'5','৬':'6','৭':'7','৮':'8','৯':'9'};
    const normalized = text.replace(/[০-৯]/g, d => bengaliDigits[d]);
    const digitsOnly = normalized.replace(/\D/g, '');

    // Bangladeshi phone check: 11-digit starting with 013-019 or +8801...
    if (/(^|01|8801|\+8801)[3-9]\d{8}/.test(digitsOnly) || (digitsOnly.length >= 10 && /(01[3-9]\d{8})/.test(digitsOnly))) {
        return {
            allowed: false,
            reason: "Sharing direct mobile or phone numbers is not permitted. Please communicate exclusively through PackBang chat."
        };
    }

    // Spelled-out numbers (English & phonetic)
    const spelledOutRegex = /\b(zero|one|two|three|four|five|six|seven|eight|nine|shunno|ek|dui|tin|char|pach|choy|shat|aat|noy)\s+(one|seven|eight|nine|three|four|five|six)\b/i;
    if (spelledOutRegex.test(normalized)) {
        return {
            allowed: false,
            reason: "Phone numbers cannot be shared using spelled-out words."
        };
    }

    // 3. Social media, external messaging & off-platform payment attempts
    const restrictedPatterns = [
        { regex: /\b(whatsapp|what's\s*app|whatapp|wa\.me|imo|telegram|viber|skype|wechat)\b/i, label: "external chat applications (WhatsApp, Imo, Telegram, etc.)" },
        { regex: /\b(facebook|fb\.com|instagram|insta|linkedin|youtube)\b/i, label: "social media links" },
        { regex: /\b(call\s*me|phone\s*me|contact\s*me\s*at|ring\s*me|reach\s*me\s*at|my\s*number)\b/i, label: "direct contact requests" },
        { regex: /\b(bkash|b-kash|nagad|rocket|upay|bank\s*transfer|cash\s*outside|offline\s*payment)\b/i, label: "offline payment or external money transfers" },
        { regex: /\b(personal\s*address|shop\s*address|meet\s*me\s*at|deal\s*outside|direct\s*deal)\b/i, label: "outside deals or personal meetups" }
    ];

    for (const item of restrictedPatterns) {
        if (item.regex.test(normalized)) {
            return {
                allowed: false,
                reason: `Sharing ${item.label} is prohibited by platform safety policies.`
            };
        }
    }

    return { allowed: true };
}

// Helper to mask customer names for safe platform reviews (prevents off-platform contact)
function maskCustomerName(name) {
    if (!name || typeof name !== 'string') return 'Verified Buyer';
    const trimmed = name.trim();
    if (trimmed.length <= 2) return trimmed.charAt(0) + '***';
    return trimmed.charAt(0) + '***' + trimmed.slice(-1);
}

// Calculate authenticated trader performance statistics (matches trade stats badge)
async function getTraderStats(sellerId, sellerName = 'PackBang Direct') {
    const isDirectAdmin = !sellerId || sellerId === 'admin' || sellerId === 'admin-direct';
    let seller = null;
    if (!isDirectAdmin) {
        seller = await Seller.findOne({
            $or: [
                { id: sellerId },
                { phone: sellerId },
                { _id: mongoose.Types.ObjectId.isValid(sellerId) ? sellerId : null }
            ].filter(Boolean)
        }).lean();
    }

    const effectiveName = seller ? (seller.shopName || seller.ownerName || sellerName) : (sellerName || 'PackBang Direct');
    const querySellerId = seller ? (seller.id || seller.phone) : 'admin';

    // Query approved reviews
    let reviews = [];
    try {
        reviews = await Review.find({
            $or: [
                { sellerId: querySellerId },
                { sellerName: effectiveName }
            ],
            status: 'approved'
        }).sort({ createdAt: -1 }).limit(20).lean();
    } catch (e) {
        reviews = [];
    }

    const reviewCount = reviews.length;
    let avgRating = 4.95;
    let positivePct = 99.88;

    if (reviewCount > 0) {
        const sum = reviews.reduce((acc, r) => acc + (r.rating || 5), 0);
        avgRating = Number((sum / reviewCount).toFixed(2));
        const positiveCount = reviews.filter(r => (r.rating || 5) >= 4).length;
        positivePct = Number(((positiveCount / reviewCount) * 100).toFixed(2));
    }

    // Trades count
    let completedTrades = 3087;
    try {
        if (!isDirectAdmin) {
            const customCompleted = await CustomOrder.countDocuments({
                assignedSellerId: querySellerId,
                status: { $in: ['seller_completed', 'received', 'completed'] }
            });
            const base = (seller && seller.totalTrades) ? seller.totalTrades : 0;
            completedTrades = base + customCompleted;
            if (completedTrades < 50) completedTrades = 50 + (reviewCount * 14);
        } else {
            const totalSales = await Sale.countDocuments();
            completedTrades = Math.max(3087, totalSales);
        }
    } catch (e) {
        completedTrades = 3087;
    }

    return {
        sellerId: querySellerId,
        sellerName: effectiveName,
        avatarChar: (effectiveName.charAt(0) || 'P').toUpperCase(),
        tradesCount: completedTrades,
        completionRate: '99.80',
        positiveFeedbackRate: positivePct.toFixed(2),
        averageRating: avgRating.toFixed(2),
        reviewCount: reviewCount,
        isVerified: seller ? (seller.isVerified || seller.kycStatus === 'verified') : true,
        kycStatus: seller ? (seller.kycStatus || 'verified') : 'verified',
        badge: isDirectAdmin ? 'Official Platform Store' : (seller && seller.kycStatus === 'verified' ? 'Verified Manufacturer' : 'Verified Supplier'),
        tier: (seller && seller.tier) || 'pro',
        categories: (seller && seller.categories && seller.categories.length) ? seller.categories : ['Corrugated Boxes', 'Courier Poly Bags', 'Bubble Wrap'],
        memberSince: (seller && seller.createdAt) ? new Date(seller.createdAt).getFullYear() : '2024',
        reviews: reviews.map(r => ({
            id: r.id,
            userName: maskCustomerName(r.userName),
            rating: r.rating,
            comment: r.comment,
            reviewType: r.reviewType,
            productName: r.productName,
            customOrderTitle: r.customOrderTitle,
            createdAt: r.createdAt
        }))
    };
}

// ==========================================
// CUSTOM ORDER - CREATE PAGE (Customer)
// ==========================================
// ==========================================
// CUSTOM ORDER - REDIRECT TO MAKE CUSTOM ORDER
// ==========================================
app.get("/custom-order", (req, res) => {
    res.redirect("/custom-orders");
});

// ---------- HELPER: VERIFY SELLER CAN BID ON CUSTOM ORDER (KYC REQUIRED) ----------
async function verifySellerCanBidCustomOrder(sellerId, sellerPhone) {
    if (!sellerId && !sellerPhone) {
        return { allowed: true };
    }
    try {
        const queryOr = [];
        if (sellerId) {
            queryOr.push({ _id: sellerId });
            queryOr.push({ id: sellerId });
        }
        if (sellerPhone) {
            queryOr.push({ phone: sellerPhone });
        }

        const sellerDoc = await Seller.findOne({ $or: queryOr });
        if (sellerDoc) {
            const st = sellerDoc.status || 'active';
            if (st === 'suspended') {
                if (sellerDoc.suspendedUntil && new Date(sellerDoc.suspendedUntil) <= new Date()) {
                    sellerDoc.status = 'active';
                    sellerDoc.suspendedUntil = null;
                    sellerDoc.suspensionReason = '';
                    await sellerDoc.save();
                } else {
                    return {
                        allowed: false,
                        reason: `Your seller account is suspended until ${sellerDoc.suspendedUntil ? new Date(sellerDoc.suspendedUntil).toLocaleDateString() : 'further notice'}. Reason: ${sellerDoc.suspensionReason || 'Compliance review'}`
                    };
                }
            }
            if (st === 'banned') {
                return {
                    allowed: false,
                    reason: `Your seller account has been permanently banned. Reason: ${sellerDoc.banReason || 'Policy violation'}`
                };
            }

            // Custom order bidding requires Trade License and NID (front & back)
            const hasTradeLicense = Boolean(sellerDoc.tradeLicenseNumber || sellerDoc.tradeLicenseImage);
            const hasNid = Boolean(sellerDoc.nidFrontImage && sellerDoc.nidBackImage);

            if (!hasTradeLicense || !hasNid) {
                return {
                    allowed: false,
                    requiresKyc: true,
                    reason: "To place bids on custom orders, you must provide your Trade License and National ID (NID Front & Back parts) in your seller profile."
                };
            }

            return { allowed: true };
        }
    } catch (e) {
        console.warn("Seller KYC check note:", e.message);
    }
    return { allowed: true };
}

// ==========================================
// CUSTOM ORDER ROUTES
// ==========================================

// ---------- Middleware: Seller or Admin ----------
const requireSellerOrAdmin = (req, res, next) => {
    if (req.session && req.session.user) {
        const role = req.session.user.role;
        if (role === 'seller' || role === 'admin' || role === 'superadmin' || req.session.user.isSuperAdmin) {
            return next();
        }
    }
    res.status(403).send("Access Denied: Seller or Admin permissions required.");
};

// ==========================================
// CUSTOM ORDER - CREATE (with Image Upload)
// ==========================================
const uploadOrderImages = multer({
    storage: productStorage, // Cloudinary storage (আপনার আগের productStorage ব্যবহার করুন)
    limits: { fileSize: 5 * 1024 * 1024 } // 5MB per file
}).array('orderImages', 5); // Max 5 images

app.post("/api/custom-order/create", requireAuth, uploadOrderImages, async (req, res) => {
    const { title, description, budget, quantity, unit, unitPrice, deadline, termsAccepted } = req.body;

    try {
        if (!title || !description) {
            return res.status(400).json({ success: false, message: "Title and description are required." });
        }

        const qtyNum = parseInt(quantity) || 1;
        const unitPriceNum = parseFloat(unitPrice) || 0;
        const budgetNum = parseFloat(budget) || (qtyNum * unitPriceNum);

        // Validation: Amount and quantity cannot be minus/negative
        if (qtyNum < 1) {
            return res.status(400).json({ success: false, message: "Quantity must be at least 1." });
        }
        if (unitPriceNum < 0 || budgetNum < 0) {
            return res.status(400).json({ success: false, message: "Budget amounts cannot be negative figures." });
        }

        // Validation: Terms and conditions checkbox
        if (termsAccepted !== 'true' && termsAccepted !== true) {
            return res.status(400).json({ success: false, message: "You must accept the Terms and Conditions to submit a custom order." });
        }

        let imageUrls = [];
        if (req.files && req.files.length > 0) {
            imageUrls = req.files.map(file => file.path);
        }

        const commissionConfig = await getAdminCommissionConfig();
        const totalFeePct = commissionConfig.percent || 5.0;
        const feeAmount = Math.round((budgetNum * totalFeePct) / 100 * 100) / 100;
        const grandTotalVal = Math.round((budgetNum + feeAmount) * 100) / 100;

        const order = new CustomOrder({
            id: "CO-" + Date.now(),
            customerId: req.session.user.id || req.session.user._id,
            customerName: req.session.user.profile?.name || req.session.user.username,
            customerEmail: req.session.user.profile?.email || req.session.user.username,
            customerPhone: req.session.user.profile?.phone || '',
            title: title.trim(),
            description: description.trim(),
            quantity: qtyNum,
            unit: (unit || 'KG').trim(),
            unitPrice: unitPriceNum,
            budget: budgetNum,
            adminCommissionPercent: totalFeePct,
            adminCommissionAmount: feeAmount,
            adminFeePercent: totalFeePct,
            adminFeeAmount: feeAmount,
            grandTotal: grandTotalVal,
            deadline: deadline ? new Date(deadline) : null,
            images: imageUrls,
            termsAccepted: true,
            status: 'pending'
        });

        await order.save();

        // Broadcast real-time signal to all sellers
        broadcastSellerSignal({
            event: "CUSTOM_ORDER_CREATED",
            orderId: order.id,
            title: order.title,
            customerName: order.customerName,
            budget: order.budget,
            quantity: order.quantity
        });

        res.json({ success: true, message: "Custom order created successfully!", order });
    } catch (err) {
        console.error("Custom order creation error:", err);
        res.status(500).json({ success: false, message: err.message });
    }
});

// ---------- GET ALL CUSTOM ORDERS (Admin/Seller) ----------
// ---------- PUBLIC API: APPROVED CUSTOM ORDERS ----------
app.get("/api/public/approved-custom-orders", async (req, res) => {
    try {
        const orders = await CustomOrder.find({ status: { $in: ['approved', 'pending'] } }).sort({ createdAt: -1 });
        res.json({ success: true, orders });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.post("/api/public/custom-order/:id/bid", async (req, res) => {
    const { sellerId, sellerPhone, sellerName, amount, unitPrice, deliveryTime, note, termsAccepted } = req.body;
    try {
        // Custom order bidding requires Trade License and NID (KYC updated)
        const kycCheck = await verifySellerCanBidCustomOrder(sellerId, sellerPhone);
        if (!kycCheck.allowed) {
            return res.status(403).json({ success: false, requiresKyc: kycCheck.requiresKyc || false, message: kycCheck.reason });
        }
        if (termsAccepted !== undefined && termsAccepted !== true && termsAccepted !== 'true') {
            return res.status(400).json({ success: false, message: "You must accept the Seller Manufacturing Terms & Conditions to submit a quotation." });
        }
        const order = await CustomOrder.findOne({ id: req.params.id });
        if (!order) return res.status(404).json({ success: false, message: "Order not found" });
        if (order.status !== 'approved') return res.status(400).json({ success: false, message: "Order is not open for bidding" });

        const parsedAmount = parseFloat(amount);
        const parsedUnitPrice = unitPrice ? parseFloat(unitPrice) : parsedAmount;
        const totalCalculated = (order.quantity && order.quantity > 0) ? Math.round(parsedUnitPrice * order.quantity * 100) / 100 : parsedAmount;

        const bid = {
            sellerId: sellerId || ('SELLER-' + Date.now()),
            sellerPhone: sellerPhone || '',
            sellerName: sellerName || 'Verified Packaging Supplier',
            amount: parsedUnitPrice,
            unitPrice: parsedUnitPrice,
            totalAmount: totalCalculated,
            deliveryTime: deliveryTime || '3-5 Days',
            note: note || '',
            termsAccepted: true,
            status: 'pending',
            createdAt: new Date()
        };
        order.bids.push(bid);
        order.updatedAt = new Date();
        await order.save();
        res.json({ success: true, message: "Bid placed successfully", bid, order });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.get(["/api/custom-orders", "/api/my-custom-orders"], requireAuth, async (req, res) => {
    try {
        const user = req.session.user;
        let filter = {};

        // If user is a seller, only display approved orders
        if (user.role === 'seller' || user.role === 'authorized_cashier') {
            filter.status = 'approved';
        }
        // Admin can view all custom orders
        // Customer only views their own orders

        const orders = await CustomOrder.find(filter).sort({ createdAt: -1 });
        res.json({ success: true, orders });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// ---------- GET CUSTOMER'S OWN ORDERS ----------
app.get("/api/customer/my-custom-orders", requireAuth, async (req, res) => {
    try {
        const userId = req.session.user.id;
        const orders = await CustomOrder.find({ customerId: userId }).sort({ createdAt: -1 });
        res.json({ success: true, orders });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// ---------- GET SINGLE CUSTOM ORDER ----------
app.get("/api/custom-order/:id", requireAuth, async (req, res) => {
    try {
        const order = await CustomOrder.findOne({ id: req.params.id });
        if (!order) return res.status(404).json({ success: false, message: "Order not found" });

        // Check permission: customer can view own, admin/seller can view approved
        const user = req.session.user;
        if (order.customerId !== user.id && user.role !== 'admin' && user.role !== 'superadmin' && user.role !== 'seller') {
            return res.status(403).json({ success: false, message: "Access denied" });
        }
        res.json({ success: true, order });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// ---------- ADMIN: APPROVE/REJECT CUSTOM ORDER ----------
app.put("/api/admin/custom-order/:id", requireAdmin, async (req, res) => {
    const { status, adminNotes } = req.body;

    try {
        const order = await CustomOrder.findOne({ id: req.params.id });
        if (!order) return res.status(404).json({ success: false, message: "Order not found" });

        if (!['approved', 'rejected'].includes(status)) {
            return res.status(400).json({ success: false, message: "Invalid status" });
        }

        order.status = status;
        if (adminNotes) order.adminNotes = adminNotes;
        order.updatedAt = new Date();
        await order.save();

        res.json({ success: true, message: `Order ${status} successfully`, order });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// ---------- SELLER: PLACE BID ----------
app.post("/api/custom-order/:id/bid", requireSellerOrAdmin, async (req, res) => {
    const { amount, deliveryTime, note } = req.body;
    const user = req.session.user;

    try {
        // Custom order bidding requires Trade License and NID (KYC updated)
        const kycCheck = await verifySellerCanBidCustomOrder(user.id, user.phone);
        if (!kycCheck.allowed) {
            return res.status(403).json({ success: false, requiresKyc: kycCheck.requiresKyc || false, message: kycCheck.reason });
        }
        const order = await CustomOrder.findOne({ id: req.params.id });
        if (!order) return res.status(404).json({ success: false, message: "Order not found" });

        if (order.status !== 'approved') {
            return res.status(400).json({ success: false, message: "Order is not open for bidding" });
        }

        // Check if seller already bid
        const existingBid = order.bids.find(b => b.sellerId === user.id);
        if (existingBid) {
            return res.status(400).json({ success: false, message: "You have already placed a bid on this order" });
        }

        const bid = {
            sellerId: user.id,
            sellerName: user.profile?.name || user.username,
            amount: parseFloat(amount),
            deliveryTime: deliveryTime || '',
            note: note || '',
            status: 'pending'
        };

        order.bids.push(bid);
        order.updatedAt = new Date();
        await order.save();

        res.json({ success: true, message: "Bid placed successfully", bid });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// ---------- CUSTOMER / ADMIN: ACCEPT/REJECT BID ----------
app.put(["/api/custom-order/:orderId/bid/:bidId", "/api/admin/custom-order/:orderId/bid/:bidId"], requireAuth, async (req, res) => {
    const { action } = req.body; // 'accept' or 'reject'
    const user = req.session.user;

    try {
        const order = await CustomOrder.findOne({ id: req.params.orderId });
        if (!order) return res.status(404).json({ success: false, message: "Order not found" });

        // Permission check: customer who placed the order OR admin
        const isOwner = order.customerId === user.id;
        const isAdmin = user.role === 'admin' || user.role === 'superadmin' || user.isSuperAdmin;

        if (!isOwner && !isAdmin) {
            return res.status(403).json({ success: false, message: "Only the customer who created this order or an administrator can accept or reject bids." });
        }

        const bidIndex = order.bids.findIndex(b => b._id.toString() === req.params.bidId);
        if (bidIndex === -1) return res.status(404).json({ success: false, message: "Bid not found" });

        if (action === 'accept') {
            order.bids.forEach((b, idx) => {
                if (idx !== bidIndex) b.status = 'rejected';
            });
            const selectedBid = order.bids[bidIndex];
            selectedBid.status = 'accepted';
            order.status = 'assigned';
            order.selectedBidId = selectedBid._id;
            order.assignedSellerId = selectedBid.sellerId;
            order.assignedSellerName = selectedBid.sellerName;
            const unitPrice = selectedBid.amount;
            const qty = order.quantity || 1;
            order.agreedPrice = Math.round(unitPrice * qty * 100) / 100;
            order.paymentStatus = 'unpaid';
            order.payoutStatus = 'pending';

            if (!order.messages) order.messages = [];
            order.messages.push({
                senderId: 'SYSTEM',
                senderName: 'PackBang Escrow System',
                senderRole: 'admin',
                sellerId: selectedBid.sellerId,
                text: `Supplier ${selectedBid.sellerName} assigned for quotation of BDT ${unitPrice}/pc (Total: BDT ${order.agreedPrice}). Customer must deposit payment to Admin Escrow before production begins.`,
                createdAt: new Date()
            });
        } else if (action === 'reject') {
            order.bids[bidIndex].status = 'rejected';
        } else {
            return res.status(400).json({ success: false, message: "Invalid action" });
        }

        order.updatedAt = new Date();
        await order.save();

        res.json({ success: true, message: "Bid " + action + "ed successfully", order });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// Alias POST for decision
app.post("/api/custom-order/:orderId/bid/:bidId/decision", requireAuth, async (req, res) => {
    req.url = "/api/custom-order/" + req.params.orderId + "/bid/" + req.params.bidId;
    req.method = 'PUT';
    app._router.handle(req, res);
});

// ---------- CHAT / MESSAGING ENDPOINTS (STORE USER) ----------
app.get("/api/custom-order/:id/messages", requireAuth, async (req, res) => {
    try {
        const order = await CustomOrder.findOne({ id: req.params.id });
        if (!order) return res.status(404).json({ success: false, message: "Order not found" });

        const user = req.session.user;
        const isOwner = order.customerId === user.id;
        const isAdmin = user.role === 'admin' || user.role === 'superadmin' || user.isSuperAdmin;
        const isSeller = user.role === 'seller';

        if (!isOwner && !isAdmin && !isSeller) {
            return res.status(403).json({ success: false, message: "Access denied" });
        }

        const sellerId = req.query.sellerId;
        let messages = order.messages || [];
        if (sellerId) {
            messages = messages.filter(m => m.sellerId === sellerId);
        }

        res.json({ success: true, messages });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.post("/api/custom-order/:id/message", requireAuth, async (req, res) => {
    const { sellerId, text } = req.body;
    const user = req.session.user;

    const validation = validateDisintermediation(text);
    if (!validation.allowed) {
        return res.status(400).json({ success: false, blocked: true, message: validation.reason });
    }

    try {
        const order = await CustomOrder.findOne({ id: req.params.id });
        if (!order) return res.status(404).json({ success: false, message: "Order not found" });

        const isOwner = order.customerId === user.id;
        const isAdmin = user.role === 'admin' || user.role === 'superadmin';
        const isSeller = user.role === 'seller';

        if (!isOwner && !isAdmin && !isSeller) {
            return res.status(403).json({ success: false, message: "Access denied" });
        }

        const targetSellerId = sellerId || (isSeller ? user.id : (order.bids[0]?.sellerId || 'general'));
        const newMsg = {
            senderId: user.id,
            senderName: user.profile?.name || user.username || (isOwner ? 'Buyer' : 'Supplier'),
            senderRole: isOwner ? 'customer' : (isAdmin ? 'admin' : 'seller'),
            sellerId: targetSellerId,
            text: text.trim(),
            createdAt: new Date()
        };

        if (!order.messages) order.messages = [];
        order.messages.push(newMsg);
        order.updatedAt = new Date();
        await order.save();

        res.json({ success: true, message: "Message sent successfully", chatMessage: newMsg });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// ==========================================
// SELLER MARKETPLACE PRODUCT REST ENDPOINTS
// ==========================================

// 1. GET /api/seller/categories - Returns category hierarchy for seller product listings
app.get('/api/seller/categories', async (req, res) => {
    try {
        const categories = await Category.find().sort({ order: 1 });
        res.json({
            success: true,
            categories: categories.map(c => ({
                id: c._id,
                name: c.name,
                parentId: c.parentId || null,
                image: c.image || ''
            }))
        });
    } catch (err) {
        console.error("Seller categories error:", err);
        res.status(500).json({ success: false, message: "Failed to fetch categories" });
    }
});

// 2. GET /api/seller/products - Fetch products listed by a seller
app.get('/api/seller/products', async (req, res) => {
    try {
        const { sellerId, sellerPhone, category, status } = req.query;
        const query = { isActive: true };

        if (sellerId && sellerPhone) {
            query.$or = [{ sellerId: sellerId }, { sellerPhone: sellerPhone }];
        } else if (sellerId) {
            query.sellerId = sellerId;
        } else if (sellerPhone) {
            query.sellerPhone = sellerPhone;
        }

        if (category && category !== 'All') {
            query.category = category;
        }

        if (status === 'in_stock') {
            query.stock = { $gt: 5 };
        } else if (status === 'low_stock') {
            query.stock = { $gt: 0, $lte: 5 };
        } else if (status === 'out_of_stock') {
            query.stock = { $lte: 0 };
        }

        const products = await Product.find(query).sort({ createdAt: -1 });

        // Calculate summary stats
        const totalStockValue = products.reduce((sum, p) => sum + ((p.price || 0) * (p.stock || 0)), 0);
        const lowStockCount = products.filter(p => (p.stock || 0) <= 5).length;

        res.json({
            success: true,
            count: products.length,
            stats: {
                totalProducts: products.length,
                totalStockValue,
                lowStockCount
            },
            products
        });
    } catch (err) {
        console.error("Seller products fetch error:", err);
        res.status(500).json({ success: false, message: "Error fetching seller products" });
    }
});

// 3. POST /api/seller/products/upload-image - Upload product images to Cloudinary
app.post('/api/seller/products/upload-image', (req, res) => {
    uploadMultiple(req, res, (err) => {
        if (err) {
            console.error("Seller image upload error:", err);
            return res.status(400).json({ success: false, message: err.message || "Upload error" });
        }
        if (!req.files || req.files.length === 0) {
            return res.status(400).json({ success: false, message: "No files uploaded" });
        }
        const fileUrls = req.files.map(f => f.path);
        res.json({
            success: true,
            urls: fileUrls,
            url: fileUrls[0]
        });
    });
});

// 4. POST /api/seller/products/create - Create product directly from seller dashboard
app.post('/api/seller/products/create', (req, res, next) => {
    const contentType = req.headers['content-type'] || '';
    if (contentType.includes('multipart/form-data')) {
        uploadMultiple(req, res, (err) => {
            if (err) {
                console.error("Upload error:", err);
                return res.status(400).json({ success: false, message: err.message });
            }
            next();
        });
    } else {
        next();
    }
}, async (req, res) => {
    try {
        const {
            name,
            title,
            price,
            originalPrice,
            category,
            stock,
            moq,
            unit,
            description,
            colors,
            sizes,
            variants,
            sellerId,
            sellerName,
            sellerPhone,
            sellerBadge,
            images: providedImages,
            imagePath: providedImagePath
        } = req.body;

        // Check if seller account is suspended or banned
        if (sellerId || sellerPhone) {
            try {
                const sellerDoc = await Seller.findOne({
                    $or: [
                        ...(sellerId ? [{ _id: sellerId }, { id: sellerId }] : []),
                        ...(sellerPhone ? [{ phone: sellerPhone }] : [])
                    ]
                });
                if (sellerDoc) {
                    if (sellerDoc.status === 'suspended') {
                        if (sellerDoc.suspendedUntil && new Date(sellerDoc.suspendedUntil) <= new Date()) {
                            sellerDoc.status = 'active';
                            sellerDoc.suspendedUntil = null;
                            await sellerDoc.save();
                        } else {
                            return res.status(403).json({
                                success: false,
                                message: `Your seller account is suspended until ${sellerDoc.suspendedUntil ? new Date(sellerDoc.suspendedUntil).toLocaleDateString() : 'further notice'}. Reason: ${sellerDoc.suspensionReason || 'Compliance review'}`
                            });
                        }
                    }
                    if (sellerDoc.status === 'banned') {
                        return res.status(403).json({
                            success: false,
                            message: `Your seller account has been permanently banned. Reason: ${sellerDoc.banReason || 'Policy violation'}`
                        });
                    }
                }
            } catch (e) {}
        }

        const productName = (name || title || '').trim();
        if (!productName) {
            return res.status(400).json({ success: false, message: "Product name is required." });
        }
        if (!price || isNaN(parseFloat(price))) {
            return res.status(400).json({ success: false, message: "Valid product price is required." });
        }

        let allImages = [];
        let mainImage = '/uploads/default.jpg';

        if (req.files && req.files.length > 0) {
            allImages = req.files.map(f => f.path);
            mainImage = req.files[0].path;
        } else if (Array.isArray(providedImages) && providedImages.length > 0) {
            allImages = providedImages.filter(img => img && typeof img === 'string');
            mainImage = allImages[0] || providedImagePath || '/uploads/default.jpg';
        } else if (typeof providedImages === 'string' && providedImages.trim()) {
            allImages = providedImages.split(',').map(s => s.trim()).filter(Boolean);
            mainImage = allImages[0] || '/uploads/default.jpg';
        } else if (providedImagePath) {
            mainImage = providedImagePath;
            allImages = [providedImagePath];
        }

        // Process variants
        let variantArray = [];
        if (typeof variants === 'string') {
            try { variantArray = JSON.parse(variants); } catch (e) { variantArray = []; }
        } else if (Array.isArray(variants)) {
            variantArray = variants;
        }

        // Colors & Sizes
        const colorArray = Array.isArray(colors)
            ? colors
            : (colors ? String(colors).split(',').map(c => c.trim()).filter(Boolean) : []);
        const sizeArray = Array.isArray(sizes)
            ? sizes
            : (sizes ? String(sizes).split(',').map(s => s.trim()).filter(Boolean) : []);

        const numericStock = parseInt(stock) || 0;
        const numericPrice = parseFloat(price);
        const numericOrigPrice = (originalPrice && !isNaN(parseFloat(originalPrice))) ? parseFloat(originalPrice) : null;
        const numericMoq = Math.max(1, parseInt(moq) || 1);

        const postConfig = await getSellerPostConfig();
        const requireApproval = postConfig.requireApproval === true;
        const initialStatus = requireApproval ? 'pending' : 'approved';
        const initialActive = requireApproval ? false : true;

        const newProduct = new Product({
            id: "PROD-S-" + Date.now() + "-" + Math.floor(Math.random() * 1000),
            name: productName,
            price: numericPrice,
            originalPrice: numericOrigPrice,
            stock: numericStock,
            stockStatus: computeStockStatus(numericStock),
            imagePath: mainImage,
            images: allImages.length > 0 ? allImages : [mainImage],
            category: category || 'Packaging',
            moq: numericMoq,
            unit: unit || 'pcs',
            description: description || '',
            colors: colorArray,
            sizes: sizeArray,
            variants: variantArray,
            sellerId: sellerId || 'SELLER-DIRECT',
            sellerName: sellerName || 'Verified Packaging Supplier',
            sellerPhone: sellerPhone || '',
            sellerBadge: sellerBadge || 'Factory Direct',
            sellerRating: 4.9,
            isActive: initialActive,
            approvalStatus: initialStatus,
            itSupportPercent: postConfig.itSupportPercent || 1.5,
            adminCommissionPercent: postConfig.adminCommissionPercent || 3.5,
            totalFeePercent: postConfig.totalFeePercent || 5.0
        });

        await newProduct.save();

        // Broadcast to live storefront clients if active
        if (initialActive) {
            try {
                broadcastRefresh({ action: "product_created", product: newProduct });
            } catch (e) {}
        }

        res.status(201).json({
            success: true,
            message: requireApproval
                ? "Product submitted for review! It will appear in the marketplace once approved by admin."
                : "Product listed successfully on PackBang marketplace!",
            product: newProduct
        });
    } catch (err) {
        console.error("Seller create product error:", err);
        res.status(500).json({ success: false, message: "Error saving product to catalog: " + err.message });
    }
});

// 5. PUT /api/seller/products/:id - Update product details
app.put('/api/seller/products/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const {
            name,
            price,
            originalPrice,
            stock,
            moq,
            unit,
            category,
            description,
            isActive,
            images,
            imagePath
        } = req.body;

        const updateData = { updatedAt: new Date() };

        if (name) updateData.name = name.trim();
        if (price !== undefined) updateData.price = parseFloat(price);
        if (originalPrice !== undefined) updateData.originalPrice = originalPrice ? parseFloat(originalPrice) : null;
        if (stock !== undefined) {
            updateData.stock = parseInt(stock) || 0;
            updateData.stockStatus = computeStockStatus(updateData.stock);
        }
        if (moq !== undefined) updateData.moq = Math.max(1, parseInt(moq) || 1);
        if (unit) updateData.unit = unit.trim();
        if (category) updateData.category = category.trim();
        if (description !== undefined) updateData.description = description;
        if (isActive !== undefined) updateData.isActive = Boolean(isActive);
        if (images && Array.isArray(images) && images.length > 0) {
            updateData.images = images;
            updateData.imagePath = images[0];
        } else if (imagePath) {
            updateData.imagePath = imagePath;
        }

        const updated = await Product.findOneAndUpdate(
            { id: id },
            { $set: updateData },
            { new: true }
        );

        if (!updated) {
            return res.status(404).json({ success: false, message: "Product not found" });
        }

        try {
            broadcastRefresh({ action: "product_updated", product: updated });
        } catch (e) {}

        res.json({
            success: true,
            message: "Product updated successfully",
            product: updated
        });
    } catch (err) {
        console.error("Seller update product error:", err);
        res.status(500).json({ success: false, message: "Failed to update product" });
    }
});

// 6. DELETE /api/seller/products/:id - Deactivate/Delete product
app.delete('/api/seller/products/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const result = await Product.findOneAndUpdate(
            { id: id },
            { $set: { isActive: false, updatedAt: new Date() } },
            { new: true }
        );

        if (!result) {
            return res.status(404).json({ success: false, message: "Product not found" });
        }

        try {
            broadcastRefresh({ action: "product_deleted", productId: id });
        } catch (e) {}

        res.json({
            success: true,
            message: "Product removed from marketplace listing"
        });
    } catch (err) {
        console.error("Seller delete product error:", err);
        res.status(500).json({ success: false, message: "Failed to delete product" });
    }
});

// 7. GET /api/seller/orders - Fetch orders belonging strictly to the individual seller
app.get('/api/seller/orders', async (req, res) => {
    try {
        const { sellerId, sellerPhone } = req.query;
        if (!sellerId && !sellerPhone) {
            return res.json({ success: true, count: 0, orders: [], stats: { totalRevenue: 0, totalOrders: 0, pendingShipments: 0 } });
        }

        // Find all product IDs belonging to this seller
        const sellerProducts = await Product.find({
            $or: [{ sellerId: sellerId }, { sellerPhone: sellerPhone }]
        }).select('id name price');
        const sellerProductIds = new Set(sellerProducts.map(p => p.id));

        // Query standard sales
        const sales = await Sale.find({
            $or: [
                { 'products.productId': { $in: Array.from(sellerProductIds) } },
                { sellerId: sellerId }
            ]
        }).sort({ saleDate: -1 }).limit(50);

        // Query custom orders
        const customOrders = await CustomOrder.find({
            $or: [
                { assignedSellerId: sellerId },
                { 'bids.sellerId': sellerId }
            ]
        }).sort({ createdAt: -1 }).limit(50);

        const mappedOrders = [];

        sales.forEach(s => {
            mappedOrders.push({
                orderId: s.saleId,
                type: 'direct_sale',
                buyerShop: s.customerName || 'Retail Customer',
                items: (s.products && s.products.length > 0)
                    ? s.products.map(p => `${p.quantity || 1}x ${p.name || 'Packaging'}`).join(', ')
                    : (s.productName || 'Packaging Item'),
                amount: s.totalAmount || (s.price * s.quantity) || 0,
                date: s.saleDate ? new Date(s.saleDate).toLocaleDateString() : 'Recent',
                status: s.status === 'Completed' || s.status === 'Delivered' ? 'Delivered' : (s.status === 'Shipped' ? 'Shipped' : 'Processing'),
                courier: s.courier && s.courier.provider ? s.courier.provider : 'Packaging Courier'
            });
        });

        customOrders.forEach(co => {
            if (co.assignedSellerId === sellerId) {
                mappedOrders.push({
                    orderId: co.id,
                    type: 'custom_order',
                    buyerShop: co.customerName || 'Verified Merchant',
                    items: `${co.quantity ? co.quantity.toLocaleString() : '1'}x ${co.title || 'Custom Packaging'}`,
                    amount: co.agreedPrice || co.budget || 0,
                    date: co.createdAt ? new Date(co.createdAt).toLocaleDateString() : 'Recent',
                    status: co.status === 'completed' ? 'Delivered' : (co.status === 'manufacturing' ? 'Processing' : (co.status === 'in_progress' ? 'Processing' : 'Pending')),
                    courier: 'Factory Dispatch'
                });
            }
        });

        const totalRevenue = mappedOrders.reduce((sum, o) => sum + (o.amount || 0), 0);
        const pendingShipments = mappedOrders.filter(o => o.status === 'Processing' || o.status === 'Pending').length;
        const deliveredOrders = mappedOrders.filter(o => o.status === 'Delivered').length;
        const regularRevenue = mappedOrders.filter(o => o.type === 'direct_sale').reduce((sum, o) => sum + (o.amount || 0), 0);
        const customRevenue = mappedOrders.filter(o => o.type === 'custom_order').reduce((sum, o) => sum + (o.amount || 0), 0);
        const regularCount = mappedOrders.filter(o => o.type === 'direct_sale').length;
        const customCount = mappedOrders.filter(o => o.type === 'custom_order').length;

        res.json({
            success: true,
            count: mappedOrders.length,
            stats: {
                totalRevenue,
                totalOrders: mappedOrders.length,
                pendingShipments,
                deliveredOrders,
                regularRevenue,
                customRevenue,
                regularCount,
                customCount
            },
            orders: mappedOrders
        });
    } catch (err) {
        console.error("Seller orders fetch error:", err);
        res.status(500).json({ success: false, message: "Error fetching seller orders" });
    }
});

// 8. GET /api/seller/metrics - Aggregate individual seller live metrics
app.get('/api/seller/metrics', async (req, res) => {
    try {
        const { sellerId, sellerPhone } = req.query;
        if (!sellerId && !sellerPhone) {
            return res.json({
                success: true,
                totalStock: 0,
                totalListings: 0,
                totalRevenue: 0,
                activeShipments: 0,
                bidsPlaced: 0
            });
        }

        const sellerProducts = await Product.find({
            isActive: true,
            $or: [{ sellerId: sellerId }, { sellerPhone: sellerPhone }]
        });

        const totalStock = sellerProducts.reduce((sum, p) => sum + (p.stock || 0), 0);
        const totalListings = sellerProducts.length;

        const bidsPlacedCount = await CustomOrder.countDocuments({
            'bids.sellerId': sellerId
        });

        const activeCustomOrders = await CustomOrder.countDocuments({
            assignedSellerId: sellerId,
            status: { $in: ['in_progress', 'manufacturing', 'in_delivery'] }
        });

        const completedCustomOrders = await CustomOrder.find({
            assignedSellerId: sellerId,
            status: 'completed'
        });
        const customRevenue = completedCustomOrders.reduce((sum, co) => sum + (co.sellerPayoutAmount || co.agreedPrice || 0), 0);

        res.json({
            success: true,
            totalStock,
            totalListings,
            totalRevenue: customRevenue,
            activeShipments: activeCustomOrders,
            bidsPlaced: bidsPlacedCount
        });
    } catch (err) {
        console.error("Seller metrics fetch error:", err);
        res.status(500).json({ success: false, message: "Error calculating seller metrics" });
    }
});


// ---------- REAL-TIME SIGNAL STREAM (FOR SELLER DASHBOARD) ----------
app.get('/api/seller/signal-stream', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    if (res.flushHeaders) res.flushHeaders();

    sellerSignalSseClients.add(res);

    res.write(`data: ${JSON.stringify({ type: 'SIGNAL_STREAM_CONNECTED', timestamp: new Date().toISOString() })}\n\n`);

    const keepAlive = setInterval(() => {
        try {
            res.write(': keepalive\n\n');
        } catch (e) {
            clearInterval(keepAlive);
        }
    }, 25000);

    req.on('close', () => {
        clearInterval(keepAlive);
        sellerSignalSseClients.delete(res);
    });
});

// ---------- PUBLIC MESSAGING ENDPOINTS (FOR seller.packbang.com) ----------
app.get("/api/public/custom-order/:id/messages", async (req, res) => {
    try {
        const order = await CustomOrder.findOne({ id: req.params.id });
        if (!order) return res.status(404).json({ success: false, message: "Order not found" });

        const sellerId = req.query.sellerId;
        let messages = order.messages || [];
        if (sellerId) {
            messages = messages.filter(m => m.sellerId === sellerId);
        }

        res.json({ success: true, messages });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.post("/api/public/custom-order/:id/message", async (req, res) => {
    const { sellerId, sellerName, text } = req.body;

    const validation = validateDisintermediation(text);
    if (!validation.allowed) {
        return res.status(400).json({ success: false, blocked: true, message: validation.reason });
    }

    try {
        const order = await CustomOrder.findOne({ id: req.params.id });
        if (!order) return res.status(404).json({ success: false, message: "Order not found" });

        const newMsg = {
            senderId: sellerId || 'SELLER-PUBLIC',
            senderName: sellerName || 'Packaging Supplier',
            senderRole: 'seller',
            sellerId: sellerId,
            text: text.trim(),
            createdAt: new Date()
        };

        if (!order.messages) order.messages = [];
        order.messages.push(newMsg);
        order.updatedAt = new Date();
        await order.save();

        res.json({ success: true, message: "Message sent successfully", chatMessage: newMsg });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// ---------- VIEW CUSTOM ORDER PAGE ----------
// ==========================================
// CUSTOM ORDER - SINGLE VIEW (Customer/Admin/Seller)
// ==========================================
app.get("/custom-order/:id", async (req, res) => {
    try {
        const order = await CustomOrder.findOne({ id: req.params.id });
        if (!order) {
            return res.status(404).send("Order not found");
        }

        let user = req.session ? req.session.user : null;
        let isSeller = false;
        let isOwner = false;
        let isAdmin = false;
        let currentSeller = null;

        // Check if customer or admin is already authenticated in session
        if (user) {
            isOwner = order.customerId === user.id;
            isAdmin = user.role === 'admin' || user.role === 'superadmin' || user.isSuperAdmin;
            isSeller = user.role === 'seller' || user.role === 'authorized_cashier';
        }

        // Support direct access for sellers via seller query parameter or seller session
        const querySellerId = req.query.sellerId || req.query.sellerPhone;
        if (!isAdmin && (!user || !isSeller)) {
            if (querySellerId) {
                const queryOr = [];
                if (typeof querySellerId === 'string' && querySellerId.match(/^[0-9a-fA-F]{24}$/)) {
                    queryOr.push({ _id: querySellerId });
                }
                queryOr.push({ id: querySellerId });
                queryOr.push({ phone: querySellerId });

                const sellerDoc = await Seller.findOne({ $or: queryOr });
                if (sellerDoc) {
                    isSeller = true;
                    currentSeller = sellerDoc;
                    if (!user) {
                        user = {
                            id: sellerDoc._id.toString(),
                            username: sellerDoc.shopName,
                            role: 'seller',
                            phone: sellerDoc.phone,
                            profile: {
                                name: sellerDoc.ownerName || sellerDoc.shopName,
                                phone: sellerDoc.phone
                            }
                        };
                    }
                }
            }
        }

        // Check if user is seller through seller session if set
        if (!isSeller && req.session && req.session.seller) {
            isSeller = true;
            currentSeller = req.session.seller;
            if (!user) {
                user = {
                    id: req.session.seller._id || req.session.seller.id,
                    username: req.session.seller.shopName,
                    role: 'seller',
                    phone: req.session.seller.phone,
                    profile: {
                        name: req.session.seller.ownerName || req.session.seller.shopName,
                        phone: req.session.seller.phone
                    }
                };
            }
        }

        // If not logged in and not recognized as seller, redirect to login
        if (!user && !isSeller) {
            return res.redirect(`/login?redirect=/custom-order/${encodeURIComponent(req.params.id)}`);
        }

        // Access control: Only owner, admin, or sellers can view custom order details
        if (!isOwner && !isAdmin && !isSeller) {
            return res.status(403).send("Access denied. You do not have permission to view this custom order.");
        }

        res.render("custom-order-detail", {
            order,
            user,
            isOwner,
            isAdmin,
            isSeller,
            currentSeller,
            isGuest: false
        });
    } catch (err) {
        console.error("Custom order detail error:", err);
        res.status(500).send("Internal Server Error");
    }
});

// ---------- CUSTOM ORDER LIST (for customers) ----------
app.get("/my-custom-orders", requireAuth, async (req, res) => {
    try {
        const userId = req.session.user.id;
        const orders = await CustomOrder.find({ customerId: userId }).sort({ createdAt: -1 });
        res.render("my-custom-orders", {
            user: req.session.user,
            orders: orders,
            isGuest: false
        });
    } catch (err) {
        console.error("❌ Error fetching custom orders:", err);
        res.status(500).send("Internal Server Error: " + err.message);
    }
});

// ==========================================
// ADMIN COMMISSION SETTINGS & APIS
// ==========================================
async function getAdminCommissionConfig() {
    try {
        let config = await Commission.findOne();
        if (!config) {
            config = new Commission({
                itMaintenancePercent: 2.5,
                adminCommissionPercent: 2.5,
                percent: 5.0
            });
            await config.save();
        } else {
            // Ensure fields are properly populated and synchronized
            let modified = false;
            if (config.itMaintenancePercent === undefined || config.itMaintenancePercent !== 2.5) {
                config.itMaintenancePercent = 2.5;
                modified = true;
            }
            if (config.adminCommissionPercent === undefined) {
                config.adminCommissionPercent = Math.max(2.5, (config.percent || 5.0) - 2.5);
                modified = true;
            }
            const expectedTotal = Math.round((config.itMaintenancePercent + config.adminCommissionPercent) * 100) / 100;
            if (config.percent !== expectedTotal) {
                config.percent = expectedTotal;
                modified = true;
            }
            if (modified) {
                await config.save();
            }
        }
        return config;
    } catch (e) {
        console.error("Commission config read error:", e);
        return {
            itMaintenancePercent: 2.5,
            adminCommissionPercent: 2.5,
            percent: 5.0
        };
    }
}

async function getAdminCommissionPercent() {
    const config = await getAdminCommissionConfig();
    return config.percent;
}

app.get("/api/public/commission", async (req, res) => {
    try {
        const config = await getAdminCommissionConfig();
        res.json({
            success: true,
            totalPercent: config.percent,
            itMaintenancePercent: config.itMaintenancePercent,
            adminCommissionPercent: config.adminCommissionPercent
        });
    } catch (err) {
        res.status(500).json({ success: false, totalPercent: 5.0 });
    }
});

app.get("/api/admin/commission", requireAdmin, async (req, res) => {
    try {
        const config = await getAdminCommissionConfig();
        res.json({
            success: true,
            itMaintenancePercent: config.itMaintenancePercent,
            adminCommissionPercent: config.adminCommissionPercent,
            totalPercent: config.percent,
            percent: config.percent // for backward compatibility
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.post("/api/admin/commission", requireAdmin, async (req, res) => {
    try {
        const itMaintenance = 2.5; // Fixed 2.5% for IT Support and Maintenance
        let adminPercent = parseFloat(req.body.adminCommissionPercent ?? req.body.adminPercent);

        // If legacy total 'percent' provided, subtract the 2.5% IT fee
        if (isNaN(adminPercent) && req.body.percent !== undefined) {
            const rawTotal = parseFloat(req.body.percent);
            adminPercent = Math.max(2.5, Math.round((rawTotal - itMaintenance) * 100) / 100);
        }

        if (isNaN(adminPercent) || adminPercent < 2.5) {
            return res.status(400).json({
                success: false,
                message: "Admin commission must be at least 2.5%."
            });
        }

        const totalPercent = Math.round((itMaintenance + adminPercent) * 100) / 100;

        let config = await Commission.findOne();
        if (!config) {
            config = new Commission({
                itMaintenancePercent: itMaintenance,
                adminCommissionPercent: adminPercent,
                percent: totalPercent,
                updatedBy: req.session && req.session.user ? (req.session.user.name || 'Admin') : 'Admin',
                updatedAt: new Date()
            });
        } else {
            config.itMaintenancePercent = itMaintenance;
            config.adminCommissionPercent = adminPercent;
            config.percent = totalPercent;
            config.updatedBy = req.session && req.session.user ? (req.session.user.name || 'Admin') : 'Admin';
            config.updatedAt = new Date();
        }
        await config.save();

        res.json({
            success: true,
            message: `Admin fee updated: IT Maintenance 2.5% + Admin Commission ${adminPercent}% = Total Admin Fee ${totalPercent}%`,
            itMaintenancePercent: config.itMaintenancePercent,
            adminCommissionPercent: config.adminCommissionPercent,
            totalPercent: config.percent,
            percent: config.percent
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});



// ==========================================
// CUSTOM ORDER ESCROW & PAYMENT WORKFLOW
// 1. Customer Pays Admin Escrow
// ==========================================
app.post("/api/custom-order/:orderId/pay", requireAuth, async (req, res) => {
    const { orderId } = req.params;
    const { paymentMethod = 'bkash', accountNumber = '' } = req.body;
    const user = req.session.user;

    try {
        const order = await CustomOrder.findOne({ id: orderId });
        if (!order) return res.status(404).json({ success: false, message: "Order not found" });

        // Only the customer who created the order or admin can pay
        const isOwner = order.customerId === user.id;
        const isAdmin = user.role === 'admin' || user.role === 'superadmin' || user.isSuperAdmin;
        if (!isOwner && !isAdmin) {
            return res.status(403).json({ success: false, message: "Only the customer can make payment for this order." });
        }

        if (order.paymentStatus === 'paid_to_admin') {
            return res.status(400).json({ success: false, message: "Payment has already been deposited to Admin Escrow for this order." });
        }

        // Smart seller assignment: if not explicitly assigned, check accepted bid or first available quote
        const acceptedBid = order.bids.find(b => b.status === 'accepted' || b._id.toString() === order.selectedBidId) || (order.bids.length > 0 ? order.bids[0] : null);
        if (!order.assignedSellerId && acceptedBid) {
            order.assignedSellerId = acceptedBid.sellerId;
            order.assignedSellerName = acceptedBid.sellerName;
            acceptedBid.status = 'accepted';
            order.selectedBidId = acceptedBid._id;
        }

        // Determine Base Product Amount (manufacturing cost)
        let productAmount = req.body.productAmount ? parseFloat(req.body.productAmount) : (order.agreedPrice || 0);
        if (productAmount <= 0) {
            if (acceptedBid) {
                productAmount = Math.round(acceptedBid.amount * (order.quantity || 1) * 100) / 100;
            } else if (order.budget && order.budget > 0) {
                productAmount = order.budget;
            } else {
                productAmount = 1000;
            }
        }

        const currentCommission = await getAdminCommissionPercent();
        const totalFeePercent = order.adminCommissionPercent || currentCommission || 5.0;
        const calculatedAdminFee = Math.round((productAmount * totalFeePercent) / 100 * 100) / 100;
        const calculatedGrandTotal = Math.round((productAmount + calculatedAdminFee) * 100) / 100;

        // Total amount customer deposits to Admin Escrow is the Grand Total (Product + Admin Fee)
        let grandTotalDeposit = req.body.grandTotal ? parseFloat(req.body.grandTotal) : calculatedGrandTotal;
        if (isNaN(grandTotalDeposit) || grandTotalDeposit <= 0) {
            grandTotalDeposit = calculatedGrandTotal;
        }

        // Process deposit into Admin Escrow via payment service
        const paymentResult = await paymentService.processCustomerEscrow({
            orderId: order.id,
            orderTitle: order.title,
            customerId: order.customerId,
            customerName: order.customerName,
            customerPhone: order.customerPhone,
            amount: grandTotalDeposit,
            paymentMethod: paymentMethod,
            accountNumber: accountNumber
        });

        order.agreedPrice = productAmount;
        order.adminCommissionPercent = totalFeePercent;
        order.adminCommissionAmount = calculatedAdminFee;
        order.adminFeePercent = totalFeePercent;
        order.adminFeeAmount = calculatedAdminFee;
        order.grandTotal = grandTotalDeposit;
        order.escrowAmount = grandTotalDeposit;
        order.sellerPayoutAmount = productAmount;
        order.paymentStatus = 'paid_to_admin';
        order.paymentMethod = paymentMethod;
        order.paymentTransactionId = paymentResult.transactionId;
        order.paidAt = new Date();
        order.status = 'in_progress';
        order.payoutStatus = 'pending';

        if (!order.messages) order.messages = [];
        order.messages.push({
            senderId: 'SYSTEM',
            senderName: 'PackBang Escrow System',
            senderRole: 'admin',
            sellerId: order.assignedSellerId,
            text: `Grand Total of BDT. ${grandTotalDeposit.toFixed(2)} (Product: BDT ${productAmount.toFixed(2)} + Total Admin Fee: BDT ${calculatedAdminFee.toFixed(2)}) received & securely deposited into Admin Escrow via ${paymentMethod.toUpperCase()} (TX: ${paymentResult.transactionId}). Assigned supplier ${order.assignedSellerName || ''} is now authorized to begin production.`,
            createdAt: new Date()
        });

        order.updatedAt = new Date();
        await order.save();

        broadcastRefresh({ action: 'custom_order_paid', orderId: order.id });

        res.json({
            success: true,
            message: paymentResult.message,
            transactionId: paymentResult.transactionId,
            order
        });
    } catch (err) {
        console.error("Custom order payment error:", err);
        res.status(500).json({ success: false, message: err.message });
    }
});

// ==========================================
// 2. Seller Marks Order Completed & Dispatched
// ==========================================
app.post(["/api/custom-order/:orderId/seller-complete", "/api/custom-order/:orderId/complete"], requireSellerOrAdmin, async (req, res) => {
    const { orderId } = req.params;
    const user = req.session.user;

    try {
        const order = await CustomOrder.findOne({ id: orderId });
        if (!order) return res.status(404).json({ success: false, message: "Order not found" });

        // Must be the assigned seller or admin
        const isAssignedSeller = order.assignedSellerId === user.id;
        const isAdmin = user.role === 'admin' || user.role === 'superadmin' || user.isSuperAdmin;
        if (!isAssignedSeller && !isAdmin) {
            return res.status(403).json({ success: false, message: "Only the assigned seller can mark this custom order as completed." });
        }

        // Must be paid to admin first
        if (order.paymentStatus !== 'paid_to_admin') {
            return res.status(400).json({ success: false, message: "Order cannot be marked completed because customer has not deposited payment to Admin Escrow yet." });
        }

        order.status = 'seller_completed';
        order.sellerCompletedAt = new Date();

        if (!order.messages) order.messages = [];
        order.messages.push({
            senderId: user.id,
            senderName: user.profile?.name || user.username,
            senderRole: 'seller',
            sellerId: order.assignedSellerId,
            text: `Production complete! The custom order has been packaged and delivered/shipped. Customer, please inspect packages and confirm receipt.`,
            createdAt: new Date()
        });

        order.updatedAt = new Date();
        await order.save();

        broadcastRefresh({ action: 'custom_order_seller_completed', orderId: order.id });

        res.json({
            success: true,
            message: "Order successfully marked as completed by seller. Customer has been asked to confirm receipt.",
            order
        });
    } catch (err) {
        console.error("Seller complete error:", err);
        res.status(500).json({ success: false, message: err.message });
    }
});

// ==========================================
// 3. Customer Confirms Order Received
// ==========================================
app.post("/api/custom-order/:orderId/confirm-received", requireAuth, async (req, res) => {
    const { orderId } = req.params;
    const user = req.session.user;

    try {
        const order = await CustomOrder.findOne({ id: orderId });
        if (!order) return res.status(404).json({ success: false, message: "Order not found" });

        // Only the customer or admin can confirm receipt
        const isOwner = order.customerId === user.id;
        const isAdmin = user.role === 'admin' || user.role === 'superadmin' || user.isSuperAdmin;
        if (!isOwner && !isAdmin) {
            return res.status(403).json({ success: false, message: "Only the customer who placed this order can confirm receipt." });
        }

        if (order.status !== 'seller_completed' && order.status !== 'in_progress' && order.status !== 'assigned') {
            return res.status(400).json({ success: false, message: "Order is not in a state ready for delivery confirmation." });
        }

        order.customerConfirmedReceived = true;
        order.customerConfirmedAt = new Date();
        order.status = 'received';
        order.payoutStatus = 'eligible'; // Eligible for admin payout

        if (!order.messages) order.messages = [];
        order.messages.push({
            senderId: user.id,
            senderName: user.profile?.name || user.username,
            senderRole: 'customer',
            sellerId: order.assignedSellerId,
            text: `Customer has successfully received and verified the custom order. Order marked as received. Escrow payout is now queued for Admin release.`,
            createdAt: new Date()
        });

        order.updatedAt = new Date();
        await order.save();

        broadcastRefresh({ action: 'custom_order_received', orderId: order.id });

        res.json({
            success: true,
            message: "Thank you! Receipt confirmed. Admin has been notified to release payout to the supplier.",
            order
        });
    } catch (err) {
        console.error("Customer confirm error:", err);
        res.status(500).json({ success: false, message: err.message });
    }
});

// ==========================================
// 4. Admin Takes Commission & Releases Payout to Seller
// ==========================================
app.post(["/api/admin/custom-order/:orderId/release-payout", "/api/admin/payout/:orderId"], requireAdmin, async (req, res) => {
    const { orderId } = req.params;
    const { payoutMethod = 'bkash', payoutAccountNumber = '', overrideConfirm = false } = req.body;

    try {
        const order = await CustomOrder.findOne({ id: orderId });
        if (!order) return res.status(404).json({ success: false, message: "Order not found" });

        if (order.paymentStatus !== 'paid_to_admin') {
            return res.status(400).json({ success: false, message: "Cannot release payout: Customer has not paid money to Admin Escrow." });
        }

        if (order.payoutStatus === 'paid') {
            return res.status(400).json({ success: false, message: "Payout for this order has already been released to the seller." });
        }

        if (!order.customerConfirmedReceived && !overrideConfirm) {
            return res.status(400).json({ success: false, message: "Customer has not yet confirmed receipt of this order. (Check 'Override Confirmation' if resolving a dispute)." });
        }

        const commissionPct = order.adminCommissionPercent || (await getAdminCommissionPercent());
        const grossAmount = order.agreedPrice || order.escrowAmount || order.budget || 0;

        if (grossAmount <= 0) {
            return res.status(400).json({ success: false, message: "Invalid order amount for payout." });
        }

        // Process seller payout via payment service
        const payoutResult = await paymentService.processSellerPayout({
            orderId: order.id,
            orderTitle: order.title,
            sellerId: order.assignedSellerId || 'UNKNOWN_SELLER',
            sellerName: order.assignedSellerName || 'Assigned Packaging Supplier',
            grossAmount: grossAmount,
            commissionPercent: commissionPct,
            payoutMethod: payoutMethod,
            payoutAccountNumber: payoutAccountNumber,
            adminId: req.session.user.id
        });

        order.adminCommissionPercent = payoutResult.commissionPercent;
        order.adminCommissionAmount = payoutResult.commissionAmount;
        order.sellerPayoutAmount = payoutResult.sellerPayoutAmount;
        order.payoutStatus = 'paid';
        order.payoutTransactionId = payoutResult.transactionId;
        order.payoutAt = new Date();
        order.status = 'completed';

        if (!order.messages) order.messages = [];
        order.messages.push({
            senderId: 'SYSTEM',
            senderName: 'PackBang Escrow System',
            senderRole: 'admin',
            sellerId: order.assignedSellerId,
            text: `Admin released payout of BDT. ${payoutResult.sellerPayoutAmount.toFixed(2)} to supplier ${order.assignedSellerName} via ${payoutMethod.toUpperCase()} (TX: ${payoutResult.transactionId}) after retaining ${payoutResult.commissionPercent}% platform commission (BDT. ${payoutResult.commissionAmount.toFixed(2)}). Order successfully completed!`,
            createdAt: new Date()
        });

        order.updatedAt = new Date();
        await order.save();

        broadcastRefresh({ action: 'custom_order_completed', orderId: order.id });

        res.json({
            success: true,
            message: payoutResult.message,
            payoutResult,
            order
        });
    } catch (err) {
        console.error("Admin payout error:", err);
        res.status(500).json({ success: false, message: err.message });
    }
});

// ==========================================
// 5. Get Payment & Escrow Breakdown for an Order
// ==========================================
app.get("/api/custom-order/:orderId/payment-details", requireAuth, async (req, res) => {
    try {
        const order = await CustomOrder.findOne({ id: req.params.orderId });
        if (!order) return res.status(404).json({ success: false, message: "Order not found" });

        const commissionPct = order.adminCommissionPercent || (await getAdminCommissionPercent());
        const total = order.agreedPrice || order.budget || 0;
        const commissionAmount = Math.round((total * commissionPct) / 100 * 100) / 100;
        const sellerPayout = Math.round((total - commissionAmount) * 100) / 100;

        const transactions = await paymentService.getOrderTransactions(order.id);

        res.json({
            success: true,
            orderId: order.id,
            totalAmount: total,
            paymentStatus: order.paymentStatus,
            paymentMethod: order.paymentMethod,
            paymentTransactionId: order.paymentTransactionId,
            paidAt: order.paidAt,
            customerConfirmedReceived: order.customerConfirmedReceived,
            customerConfirmedAt: order.customerConfirmedAt,
            commissionPercent: commissionPct,
            commissionAmount: order.adminCommissionAmount || commissionAmount,
            sellerPayoutAmount: order.sellerPayoutAmount || sellerPayout,
            payoutStatus: order.payoutStatus,
            payoutTransactionId: order.payoutTransactionId,
            payoutAt: order.payoutAt,
            transactions
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});


// ==========================================
// ADMIN: SELLER MANAGEMENT (Approve, Reject, Suspend, Ban)
// ==========================================
app.get("/admin/sellers", requireAdmin, async (req, res) => {
    try {
        const { status, search } = req.query;
        let query = {};

        if (status && status !== 'all') {
            if (status === 'pending') {
                query.status = { $in: ['pending_approval', 'pending'] };
            } else if (status === 'approved') {
                query.status = { $in: ['approved', 'active'] };
            } else {
                query.status = status;
            }
        }

        if (search && search.trim()) {
            const regex = new RegExp(search.trim(), 'i');
            query.$or = [
                { shopName: regex },
                { ownerName: regex },
                { phone: regex },
                { email: regex },
                { tradeLicenseNumber: regex },
                { nidNumber: regex }
            ];
        }

        let sellers = [];
        let counts = { total: 0, pending: 0, approved: 0, suspended: 0, banned: 0, rejected: 0 };

        try {
            const [dbSellers, totalCount, pendingCount, approvedCount, suspendedCount, bannedCount, rejectedCount] = await Promise.all([
                Seller.find(query).sort({ createdAt: -1 }),
                Seller.countDocuments(),
                Seller.countDocuments({ status: { $in: ['pending_approval', 'pending'] } }),
                Seller.countDocuments({ status: { $in: ['approved', 'active'] } }),
                Seller.countDocuments({ status: 'suspended' }),
                Seller.countDocuments({ status: 'banned' }),
                Seller.countDocuments({ status: 'rejected' })
            ]);

            sellers = dbSellers;
            counts = {
                total: totalCount,
                pending: pendingCount,
                approved: approvedCount,
                suspended: suspendedCount,
                banned: bannedCount,
                rejected: rejectedCount
            };
        } catch (dbErr) {
            console.warn("Direct Seller DB query note:", dbErr.message);
        }

        // Fallback to seller backend API if local collection is empty
        if ((!sellers || sellers.length === 0) && counts.total === 0) {
            try {
                const apiRes = await fetch(`${SELLER_BACKEND_URL}/api/admin/sellers${status ? '?status=' + status : ''}`);
                if (apiRes.ok) {
                    const data = await apiRes.json();
                    if (data.success) {
                        sellers = data.sellers || [];
                        counts = data.counts || counts;
                    }
                }
            } catch (apiErr) {
                console.warn("Seller backend API fallback note:", apiErr.message);
            }
        }

        res.render("admin-sellers", {
            user: req.session.user,
            sellers,
            counts,
            currentFilter: status || 'all',
            currentSearch: search || '',
            isGuest: false
        });
    } catch (err) {
        console.error("Admin sellers page error:", err);
        res.status(500).send("Error loading seller management");
    }
});

// JSON API: GET /api/admin/sellers
app.get("/api/admin/sellers", requireAdmin, async (req, res) => {
    try {
        const { status, search } = req.query;
        let query = {};
        if (status && status !== 'all') {
            if (status === 'pending') query.status = { $in: ['pending_approval', 'pending'] };
            else if (status === 'approved') query.status = { $in: ['approved', 'active'] };
            else query.status = status;
        }
        if (search && search.trim()) {
            const regex = new RegExp(search.trim(), 'i');
            query.$or = [{ shopName: regex }, { ownerName: regex }, { phone: regex }, { email: regex }];
        }

        const sellers = await Seller.find(query).sort({ createdAt: -1 });
        res.json({ success: true, count: sellers.length, sellers });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// POST /admin/sellers/:id/approve
app.post("/admin/sellers/:id/approve", requireAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const reviewedBy = req.session.user ? (req.session.user.username || 'Admin') : 'Admin';

        // Update in DB if exists
        try {
            const seller = await Seller.findById(id);
            if (seller) {
                seller.status = 'approved';
                seller.kycStatus = 'verified';
                seller.isVerified = true;
                seller.rejectionReason = '';
                seller.suspendedUntil = null;
                seller.suspensionReason = '';
                seller.banReason = '';
                seller.reviewedAt = new Date();
                seller.reviewedBy = reviewedBy;
                await seller.save();
            }
        } catch (e) {}

        // Forward to seller backend API
        try {
            await fetch(`${SELLER_BACKEND_URL}/api/admin/sellers/${id}/approve`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ reviewedBy })
            });
        } catch (e) {}

        res.json({ success: true, message: "Seller approved successfully. Full catalog and bidding privileges activated." });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// POST /admin/sellers/:id/reject
app.post("/admin/sellers/:id/reject", requireAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const { reason } = req.body;
        const reviewedBy = req.session.user ? (req.session.user.username || 'Admin') : 'Admin';

        try {
            const seller = await Seller.findById(id);
            if (seller) {
                seller.status = 'rejected';
                seller.kycStatus = 'rejected';
                seller.isVerified = false;
                seller.rejectionReason = (reason && reason.trim()) || 'Documents did not meet verification criteria.';
                seller.reviewedAt = new Date();
                seller.reviewedBy = reviewedBy;
                await seller.save();
            }
        } catch (e) {}

        try {
            await fetch(`${SELLER_BACKEND_URL}/api/admin/sellers/${id}/reject`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ reason, reviewedBy })
            });
        } catch (e) {}

        res.json({ success: true, message: "Seller application rejected." });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// POST /admin/sellers/:id/suspend
app.post("/admin/sellers/:id/suspend", requireAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const { durationDays, suspendedUntil, reason } = req.body;
        const reviewedBy = req.session.user ? (req.session.user.username || 'Admin') : 'Admin';

        let untilDate = suspendedUntil ? new Date(suspendedUntil) : new Date(Date.now() + (parseInt(durationDays) || 7) * 24 * 60 * 60 * 1000);

        try {
            const seller = await Seller.findById(id);
            if (seller) {
                seller.status = 'suspended';
                seller.suspendedUntil = untilDate;
                seller.suspensionReason = (reason && reason.trim()) || 'Administrative suspension.';
                seller.reviewedAt = new Date();
                seller.reviewedBy = reviewedBy;
                await seller.save();
            }
        } catch (e) {}

        try {
            await fetch(`${SELLER_BACKEND_URL}/api/admin/sellers/${id}/suspend`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ durationDays, suspendedUntil: untilDate, reason, reviewedBy })
            });
        } catch (e) {}

        res.json({ success: true, message: `Seller suspended until ${untilDate.toLocaleDateString()}.` });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// POST /admin/sellers/:id/ban
app.post("/admin/sellers/:id/ban", requireAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const { reason } = req.body;
        const reviewedBy = req.session.user ? (req.session.user.username || 'Admin') : 'Admin';

        try {
            const seller = await Seller.findById(id);
            if (seller) {
                seller.status = 'banned';
                seller.isVerified = false;
                seller.banReason = (reason && reason.trim()) || 'Permanent policy violation.';
                seller.reviewedAt = new Date();
                seller.reviewedBy = reviewedBy;
                await seller.save();
            }
        } catch (e) {}

        try {
            await fetch(`${SELLER_BACKEND_URL}/api/admin/sellers/${id}/ban`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ reason, reviewedBy })
            });
        } catch (e) {}

        res.json({ success: true, message: "Seller has been permanently banned." });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// POST /admin/sellers/:id/unsuspend
app.post("/admin/sellers/:id/unsuspend", requireAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const reviewedBy = req.session.user ? (req.session.user.username || 'Admin') : 'Admin';

        try {
            const seller = await Seller.findById(id);
            if (seller) {
                seller.status = 'approved';
                seller.isVerified = true;
                seller.suspendedUntil = null;
                seller.suspensionReason = '';
                seller.banReason = '';
                seller.reviewedAt = new Date();
                seller.reviewedBy = reviewedBy;
                await seller.save();
            }
        } catch (e) {}

        try {
            await fetch(`${SELLER_BACKEND_URL}/api/admin/sellers/${id}/unsuspend`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ reviewedBy })
            });
        } catch (e) {}

        res.json({ success: true, message: "Seller reactivated and approved successfully." });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// Alias: navbar links to /admin/custom-orders
app.get("/admin/custom-orders", requireAdmin, (req, res) => {
    res.render("admin-custom-orders", {
        user: req.session.user,
        isGuest: false
    });
});

// ==================== SELLER POST MANAGEMENT (ADMIN) ====================

// 1. GET /admin/seller-posts - Render management page
app.get("/admin/seller-posts", requireAdmin, async (req, res) => {
    try {
        const postConfig = await getSellerPostConfig();
        const products = await Product.find({
            sellerId: { $exists: true, $ne: null }
        }).sort({ createdAt: -1 });

        const totalPosts = products.length;
        const pendingCount = products.filter(p => p.approvalStatus === 'pending').length;
        const approvedCount = products.filter(p => p.approvalStatus === 'approved' && p.isActive !== false).length;
        const rejectedCount = products.filter(p => p.approvalStatus === 'rejected' || (!p.isActive && p.approvalStatus !== 'pending')).length;

        const categories = await Category.find().sort({ order: 1 });

        res.render("admin-seller-posts", {
            products,
            postConfig,
            stats: {
                totalPosts,
                pendingCount,
                approvedCount,
                rejectedCount,
                activeFeeRate: postConfig.totalFeePercent
            },
            categories,
            user: req.session.user || { name: 'Admin', role: 'admin' },
            isGuest: false,
            cartCount: 0
        });
    } catch (err) {
        console.error("Admin seller posts render error:", err);
        res.status(500).send("Error loading Seller Post Management: " + err.message);
    }
});

// 2. GET /api/admin/seller-posts/config
app.get("/api/admin/seller-posts/config", requireAdmin, async (req, res) => {
    try {
        const config = await getSellerPostConfig();
        res.json({
            success: true,
            requireApproval: config.requireApproval,
            itSupportPercent: config.itSupportPercent,
            adminCommissionPercent: config.adminCommissionPercent,
            totalFeePercent: config.totalFeePercent
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// 3. POST /api/admin/seller-posts/config - Update Approval mode and/or Commission
app.post("/api/admin/seller-posts/config", requireAdmin, async (req, res) => {
    try {
        const itSupport = 1.5; // Fixed 1.5% IT Support Charge
        let { requireApproval, adminCommissionPercent } = req.body;

        let config = await SellerPostSetting.findOne();
        if (!config) {
            config = new SellerPostSetting({
                requireApproval: false,
                itSupportPercent: itSupport,
                adminCommissionPercent: 3.5,
                totalFeePercent: 5.0
            });
        }

        if (requireApproval !== undefined) {
            config.requireApproval = (requireApproval === true || requireApproval === 'true');
        }

        if (adminCommissionPercent !== undefined && !isNaN(parseFloat(adminCommissionPercent))) {
            const adminPct = Math.max(0, parseFloat(adminCommissionPercent));
            config.adminCommissionPercent = adminPct;
            config.totalFeePercent = Math.round((itSupport + adminPct) * 100) / 100;
        }

        config.itSupportPercent = itSupport;
        config.updatedBy = req.session && req.session.user ? (req.session.user.name || 'Admin') : 'Admin';
        config.updatedAt = new Date();

        await config.save();

        res.json({
            success: true,
            message: "Marketplace settings updated successfully!",
            config: {
                requireApproval: config.requireApproval,
                itSupportPercent: config.itSupportPercent,
                adminCommissionPercent: config.adminCommissionPercent,
                totalFeePercent: config.totalFeePercent
            }
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// 4. POST /api/admin/seller-posts/:productId/approve
app.post("/api/admin/seller-posts/:productId/approve", requireAdmin, async (req, res) => {
    try {
        const { productId } = req.params;
        const product = await Product.findOne({ id: productId });
        if (!product) {
            return res.status(404).json({ success: false, message: "Product not found" });
        }

        product.approvalStatus = 'approved';
        product.isActive = true;
        product.approvedAt = new Date();
        product.approvedBy = req.session && req.session.user ? (req.session.user.name || 'Admin') : 'Admin';
        product.rejectionReason = '';
        await product.save();

        try {
            broadcastRefresh({ action: "product_approved", productId: product.id });
        } catch (e) {}

        res.json({
            success: true,
            message: `Product "${product.name}" approved and is now live on PackBang marketplace!`,
            product
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// 5. POST /api/admin/seller-posts/:productId/reject
app.post("/api/admin/seller-posts/:productId/reject", requireAdmin, async (req, res) => {
    try {
        const { productId } = req.params;
        const { reason } = req.body;
        const product = await Product.findOne({ id: productId });
        if (!product) {
            return res.status(404).json({ success: false, message: "Product not found" });
        }

        product.approvalStatus = 'rejected';
        product.isActive = false;
        product.rejectionReason = reason || 'Does not comply with marketplace catalog quality guidelines';
        await product.save();

        res.json({
            success: true,
            message: `Product "${product.name}" marked as rejected.`,
            product
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// 6. POST /api/admin/seller-posts/:productId/toggle-active
app.post("/api/admin/seller-posts/:productId/toggle-active", requireAdmin, async (req, res) => {
    try {
        const { productId } = req.params;
        const product = await Product.findOne({ id: productId });
        if (!product) {
            return res.status(404).json({ success: false, message: "Product not found" });
        }

        product.isActive = !product.isActive;
        await product.save();

        res.json({
            success: true,
            isActive: product.isActive,
            message: product.isActive
                ? `Product "${product.name}" is now visible live in marketplace.`
                : `Product "${product.name}" is now paused/hidden from marketplace.`
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// 7. DELETE /api/admin/seller-posts/:productId
app.delete("/api/admin/seller-posts/:productId", requireAdmin, async (req, res) => {
    try {
        const { productId } = req.params;
        const result = await Product.findOneAndDelete({ id: productId });
        if (!result) {
            return res.status(404).json({ success: false, message: "Product not found" });
        }

        res.json({
            success: true,
            message: `Product "${result.name}" deleted from catalog.`
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// ==================== IT SUPPORT & ADMIN COMMISSION REPORT ====================
app.get("/admin/commission-report", requireAdmin, async (req, res) => {
    try {
        const user = req.session.user;
        const [customCommConfig, sellerPostConfig, customOrders, regularSales] = await Promise.all([
            getAdminCommissionConfig(),
            getSellerPostConfig(),
            CustomOrder.find({ status: { $nin: ['rejected', 'cancelled'] } }).sort({ createdAt: -1 }),
            Sale.find({ saleId: { $regex: /^SALE-/ }, isActiveCart: { $ne: true } }).sort({ saleDate: -1 })
        ]);

        const unifiedFeeRecords = [];

        // 1. Customer Type (Custom Packaging Orders)
        customOrders.forEach(co => {
            const gross = co.agreedPrice || co.budget || 0;
            const totalPct = co.adminCommissionPercent || co.adminFeePercent || customCommConfig.percent || 5.0;
            const itPct = customCommConfig.itMaintenancePercent || 2.5; // Fixed 2.5% IT Support
            const adminPct = Math.max(0, Math.round((totalPct - itPct) * 10) / 10);

            const itAmount = Math.round(gross * (itPct / 100) * 100) / 100;
            const adminAmount = Math.round(gross * (adminPct / 100) * 100) / 100;
            const totalFee = co.adminFeeAmount || co.adminCommissionAmount || Math.round((itAmount + adminAmount) * 100) / 100;

            let statusLabel = 'Pending Escrow';
            if (co.paymentStatus === 'paid_to_admin') statusLabel = 'Escrow Secured';
            if (co.status === 'completed' || co.status === 'received') statusLabel = 'Completed';

            unifiedFeeRecords.push({
                receiptId: co.id,
                orderRefUrl: `/custom-order/${co.id}`,
                type: 'customer',
                typeLabel: 'Customer',
                description: co.title || 'Custom Packaging Order',
                customerName: co.customerName || 'Corporate Client',
                sellerName: co.assignedSellerName || (co.assignedSellerId ? 'Assigned Factory' : 'Open for Bids'),
                grossAmount: gross,
                itSupportPercent: itPct,
                itSupportAmount: itAmount,
                adminCommissionPercent: adminPct,
                adminCommissionAmount: adminAmount,
                totalFeePercent: totalPct,
                totalFeeAmount: totalFee,
                date: co.paidAt || co.createdAt || new Date(),
                status: statusLabel
            });
        });

        // 2. Seller Type (Marketplace Sales)
        regularSales.forEach(s => {
            const gross = s.totalAmount || 0;
            const itPct = sellerPostConfig.itSupportPercent || 1.5; // Fixed 1.5% IT Support
            const adminPct = sellerPostConfig.adminCommissionPercent || 3.5;
            const totalPct = sellerPostConfig.totalFeePercent || (itPct + adminPct);

            const itAmount = Math.round(gross * (itPct / 100) * 100) / 100;
            const adminAmount = Math.round(gross * (adminPct / 100) * 100) / 100;
            const totalFee = Math.round((itAmount + adminAmount) * 100) / 100;

            unifiedFeeRecords.push({
                receiptId: s.saleId,
                orderRefUrl: `/track-order?orderId=${encodeURIComponent(s.saleId)}`,
                type: 'seller',
                typeLabel: 'Seller',
                description: (s.products && s.products.length > 0)
                    ? s.products.map(p => `${p.quantity || 1}x ${p.name || 'Packaging'}`).join(', ')
                    : (s.productName || 'Marketplace Item'),
                customerName: s.customerName || 'Retail Customer',
                sellerName: s.sellerName || 'Verified Supplier',
                grossAmount: gross,
                itSupportPercent: itPct,
                itSupportAmount: itAmount,
                adminCommissionPercent: adminPct,
                adminCommissionAmount: adminAmount,
                totalFeePercent: totalPct,
                totalFeeAmount: totalFee,
                date: s.saleDate || s.createdAt || new Date(),
                status: s.status || 'Completed'
            });
        });

        // Sort newest first
        unifiedFeeRecords.sort((a, b) => new Date(b.date) - new Date(a.date));

        // Aggregates
        const totalCombinedFee = unifiedFeeRecords.reduce((sum, r) => sum + r.totalFeeAmount, 0).toFixed(2);
        const totalItCharges = unifiedFeeRecords.reduce((sum, r) => sum + r.itSupportAmount, 0).toFixed(2);
        const totalAdminCommission = unifiedFeeRecords.reduce((sum, r) => sum + r.adminCommissionAmount, 0).toFixed(2);
        const customerOrdersCount = unifiedFeeRecords.filter(r => r.type === 'customer').length;
        const sellerOrdersCount = unifiedFeeRecords.filter(r => r.type === 'seller').length;

        res.render("admin-commission-report", {
            user: user,
            records: unifiedFeeRecords,
            totalCombinedFee,
            totalItCharges,
            totalAdminCommission,
            totalOrdersCount: unifiedFeeRecords.length,
            customerOrdersCount,
            sellerOrdersCount,
            isGuest: false,
            cartCount: 0
        });
    } catch (err) {
        console.error("Admin commission report error:", err);
        res.status(500).send("Error loading IT Support & Commission Report: " + err.message);
    }
});

// ---------- SELLER DASHBOARD (Bid on orders) ----------
app.get("/seller/my-custom-orders", requireSellerOrAdmin, (req, res) => {
    res.render("seller-custom-orders", {
        user: req.session.user,
        isGuest: false
    });
});

// Alias: navbar links to /seller/custom-orders
app.get("/seller/custom-orders", requireSellerOrAdmin, (req, res) => {
    res.render("seller-custom-orders", {
        user: req.session.user,
        isGuest: false
    });
});

// Alias redirect for custom orders
app.get("/make-custom-order", (req, res) => {
    res.redirect("/custom-orders");
});

// ---------- MAKE CUSTOM ORDER PAGE (public route for logged-in users) ----------
app.get("/custom-orders", requireAuth, async (req, res) => {
    try {
        const categories = await Category.find().sort({ order: 1 });
        const terms = await getOrCreateTerms('customer');
        const commissionConfig = await getAdminCommissionConfig();
        const totalFeePercent = commissionConfig.percent || 5.0;
        res.render("make-custom-order", {
            user: req.session.user,
            isGuest: false,
            categories: categories,
            currentCategory: null,
            termsTitle: terms.title,
            termsContent: terms.content,
            totalAdminFeePercent: totalFeePercent,
            itMaintenancePercent: commissionConfig.itMaintenancePercent || 2.5,
            adminCommissionPercent: commissionConfig.adminCommissionPercent || 2.5
        });
    } catch (err) {
        console.error("Custom order page error:", err);
        res.status(500).send("Internal server error");
    }
});

// ---------- TERMS AND CONDITIONS (Admin Management & Public) ----------
app.get("/admin/terms", requireAdmin, async (req, res) => {
    try {
        const customerTerms = await getOrCreateTerms('customer');
        const sellerTerms = await getOrCreateTerms('seller');
        const activeTab = req.query.tab === 'seller' ? 'seller' : 'customer';
        res.render("admin-terms", {
            user: req.session.user,
            customerTerms,
            sellerTerms,
            activeTab,
            terms: activeTab === 'seller' ? sellerTerms : customerTerms
        });
    } catch (err) {
        console.error("Admin terms view error:", err);
        res.status(500).send("Could not load terms management.");
    }
});

app.post("/admin/terms", requireAdmin, async (req, res) => {
    try {
        const { type, title, content } = req.body;
        if (!title || !content) {
            return res.status(400).json({ success: false, message: "Title and content cannot be blank." });
        }

        const isSeller = type === 'seller' || type === 'seller_terms';
        const key = isSeller ? 'seller_terms' : 'custom_order_terms';

        let terms = await TermsCondition.findOne({ key: key });
        if (!terms) {
            terms = new TermsCondition({ key: key });
        }

        terms.title = title.trim();
        terms.content = content.trim();
        terms.lastUpdatedBy = req.session.user.username || 'Admin';
        terms.updatedAt = new Date();
        await terms.save();

        res.json({
            success: true,
            message: `${isSeller ? 'Seller' : 'Customer'} terms and conditions updated and published successfully!`,
            terms
        });
    } catch (err) {
        console.error("Admin terms save error:", err);
        res.status(500).json({ success: false, message: "Failed to save terms." });
    }
});

app.get("/api/terms", async (req, res) => {
    try {
        const type = req.query.type === 'seller' ? 'seller' : 'customer';
        const terms = await getOrCreateTerms(type);
        res.json({ success: true, type, terms });
    } catch (err) {
        res.status(500).json({ success: false, message: "Error fetching terms." });
    }
});

app.get("/terms", async (req, res) => {
    try {
        const customerTerms = await getOrCreateTerms('customer');
        const sellerTerms = await getOrCreateTerms('seller');
        const activeTab = req.query.tab === 'seller' ? 'seller' : 'customer';
        res.render("terms", {
            user: req.session ? req.session.user : null,
            customerTerms,
            sellerTerms,
            activeTab,
            terms: activeTab === 'seller' ? sellerTerms : customerTerms
        });
    } catch (err) {
        console.error("Public terms view error:", err);
        res.status(500).send("Could not display terms.");
    }
});

// ---------- PRODUCT DETAIL PAGE ----------
app.get("/product/:productId", async (req, res) => {
    try {
        const product = await Product.findOne({ id: req.params.productId, isActive: true });
        if (!product) {
            return res.status(404).send("Product not found");
        }

        const categories = await Category.find().sort({ order: 1 });
        const parentCategories = categories.filter(c => !c.parentId);
        const childCategories = categories.filter(c => c.parentId);
        const categoryTree = parentCategories.map(parent => ({
            ...parent.toObject(),
            children: childCategories.filter(child => child.parentId.toString() === parent._id.toString())
        }));

        // Related products from same category (excluding current)
        const related = await Product.find({
            isActive: true,
            category: product.category,
            id: { $ne: product.id }
        }).limit(4);

        const reviews = await Review.find({ productId: product.id, status: 'approved' }).sort({ createdAt: -1 });
        const traderStats = await getTraderStats(product.sellerId, product.sellerName);

        res.render("product-details", {
            product: product,
            reviews: reviews || [],
            traderStats: traderStats,
            relatedProducts: related,
            user: req.session.user || null,
            isGuest: !req.session.user,
            categories: categoryTree,
            currentCategory: null
        });
    } catch (err) {
        console.error("Product detail error:", err);
        res.status(500).send("Internal server error");
    }
});
// ---------- CATEGORY APIs ----------
app.get('/api/categories', async (req, res) => {
    const categories = await Category.find().sort({ order: 1 });

    // Parent categories and child categories tree structure
    const parentCategories = categories.filter(c => !c.parentId);
    const childCategories = categories.filter(c => c.parentId);

    // Map parent categories to their respective children
    const tree = parentCategories.map(parent => ({
        ...parent.toObject(),
        children: childCategories.filter(child => child.parentId.toString() === parent._id.toString())
    }));

    res.json(tree);
});

// Category Add (with Image Upload)
app.post('/api/admin/categories', requireAdmin, uploadCategoryImage, async (req, res) => {
    try {
        const { name, parentId } = req.body;
        const image = req.file ? req.file.path : ''; // ফাইল থাকলে পাথ, না থাকলে খালি

        const lastCat = await Category.findOne().sort({ order: -1 });
        const newCat = new Category({
            name,
            parentId: parentId || null,
            order: lastCat ? lastCat.order + 1 : 1,
            image: image
        });
        await newCat.save();
        res.status(201).json({ success: true, category: newCat });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

// Category Update (Edit with Image Upload) -> ID অপরিবর্তিত থাকবে
app.put('/api/admin/categories/:id', requireAdmin, uploadCategoryImage, async (req, res) => {
    try {
        const { name, parentId } = req.body;
        const updateData = { name, parentId: parentId || null };

        // নতুন ছবি আপলোড হলে আপডেট হবে, না দিলে পুরনো ছবি থাকবে
        if (req.file) {
            updateData.image = req.file.path;
        }

        const updatedCat = await Category.findByIdAndUpdate(req.params.id, updateData, { new: true });
        if (!updatedCat) return res.status(404).json({ success: false, message: "Category not found" });

        res.json({ success: true, category: updatedCat });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

app.post('/api/admin/categories/reorder', requireAdmin, async (req, res) => {
    try {
        const { orderedIds } = req.body;
        for (let i = 0; i < orderedIds.length; i++) {
            await Category.findByIdAndUpdate(orderedIds[i], { order: i + 1 });
        }
        res.json({ success: true, message: "Categories reordered successfully!" });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

app.delete('/api/admin/categories/:id', requireAdmin, async (req, res) => {
    try {
        // সাব-ক্যাটাগরি থাকলে সেগুলোও ডিলিট করা হবে
        await Category.deleteMany({ parentId: req.params.id });
        await Category.findByIdAndDelete(req.params.id);
        res.json({ success: true });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});





// ==========================================
// PACKBANG BANNER ROUTES
// ==========================================

// ---------- ADMIN BANNERS PAGE ----------
app.get("/admin/banners", requireAdmin, (req, res) => {
    res.render("admin-banners", { user: req.session.user, isGuest: false });
});

// ---------- PUBLIC: Active Banners (Home Page) ----------
app.get('/api/banners', async (req, res) => {
    try {
        const banners = await Banner.find({ isActive: true }).sort({ order: 1 });
        res.json(banners);
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// ---------- ADMIN: Get All Banners ----------
app.get('/api/admin/banners', requireAdmin, async (req, res) => {
    try {
        const banners = await Banner.find().sort({ order: 1 });
        res.json(banners);
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// ---------- ADMIN: Upload Multiple Banners ----------
app.post('/api/admin/banners', requireAdmin, uploadBanner, async (req, res) => {
    try {
        const { title, link } = req.body;

        if (!req.files || req.files.length === 0) {
            return res.status(400).json({ success: false, message: "অন্তত একটি ছবি দরকার" });
        }

        const lastBanner = await Banner.findOne().sort({ order: -1 });
        let currentOrder = lastBanner ? lastBanner.order : 0;

        const newBanners = [];
        for (const file of req.files) {
            currentOrder++;
            const banner = new Banner({
                imageUrl: file.path,
                title: title || '',
                link: link || '',
                order: currentOrder,
                isActive: true
            });
            await banner.save();
            newBanners.push(banner);
        }

        res.json({
            success: true,
            message: `${newBanners.length}টি ব্যানার আপলোড হয়েছে`,
            banners: newBanners
        });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

// ---------- ADMIN: Delete Banner ----------
app.delete('/api/admin/banners/:id', requireAdmin, async (req, res) => {
    try {
        await Banner.findByIdAndDelete(req.params.id);
        res.json({ success: true });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

// ---------- ADMIN: Toggle Active/Hidden ----------
app.put('/api/admin/banners/:id/toggle', requireAdmin, async (req, res) => {
    try {
        const banner = await Banner.findById(req.params.id);
        if (!banner) return res.status(404).json({ success: false });
        banner.isActive = !banner.isActive;
        await banner.save();
        res.json({ success: true, isActive: banner.isActive });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

// ---------- ADMIN: Reorder ----------
app.post('/api/admin/banners/reorder', requireAdmin, async (req, res) => {
    try {
        const { orderedIds } = req.body;
        for (let i = 0; i < orderedIds.length; i++) {
            await Banner.findByIdAndUpdate(orderedIds[i], { order: i + 1 });
        }
        res.json({ success: true });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});



// ---------- CART APIs ----------





app.post("/api/cart/add", async (req, res) => {
  const { productId, quantity = 1, size = '', color = '' } = req.body;

  try {
    const targetProduct = await getProductById(productId);

    if (!targetProduct) {
      return res.status(404).json({ success: false, message: "Product not found" });
    }

    // Validate against the specific size+color combo's stock (or flat stock
    // if this product has no variants), accounting for what's already in cart.
    const requestedQty = parseInt(quantity) || 1;
    const availableStock = getAvailableStock(targetProduct, size, color);

    let alreadyInCart = 0;
    if (req.session.user && req.session.cart) {
      const existing = req.session.cart.find(item => item.id === productId && item.size === size && item.color === color);
      if (existing) alreadyInCart = existing.quantity;
    } else if (!req.session.user) {
      const guestCart = await getGuestCart(req.guestSessionId);
      if (guestCart) {
        const existing = guestCart.items.find(item => item.id === productId && item.size === size && item.color === color);
        if (existing) alreadyInCart = existing.quantity;
      }
    }

    if (availableStock <= 0 || (alreadyInCart + requestedQty) > availableStock) {
      return res.status(400).json({
        success: false,
        message: `Insufficient stock for ${targetProduct.name}${size || color ? ' (' + [color, size].filter(Boolean).join(' / ') + ')' : ''}. Available: ${availableStock}`
      });
    }

    let cartCount = 0;
    let isGuest = false;

    if (req.session.user) {
      if (!req.session.cart) {
        req.session.cart = [];
      }

      const existingItem = req.session.cart.find(item => item.id === productId && item.size === size && item.color === color);
      if (existingItem) {
        existingItem.quantity += requestedQty;
      } else {
        req.session.cart.push({
          id: targetProduct.id,
          name: targetProduct.name,
          price: getVariantPrice(targetProduct, size, color),
          quantity: requestedQty,
          imagePath: targetProduct.imagePath || '',
          size: size || '',
          color: color || ''
        });
      }

      await saveUserCart(req.session.user.id, req.session.cart);
      await createOrUpdateActiveOrder(req.session.user, req.session.cart);

      cartCount = req.session.cart.reduce((sum, item) => sum + item.quantity, 0);
      isGuest = false;
      console.log("✅ Added to user cart:", req.session.cart.length, "items");

    } else {
      const guestSessionId = req.guestSessionId;
      console.log("🔍 Adding to guest cart:", guestSessionId);

      if (!guestSessionId) {
        return res.status(400).json({ success: false, message: "Guest session not found" });
      }

      let guestCart = await getGuestCart(guestSessionId);
      let items = guestCart ? guestCart.items : [];

      const existingItem = items.find(item => item.id === productId && item.size === size && item.color === color);
      if (existingItem) {
        existingItem.quantity += requestedQty;
      } else {
        items.push({
          id: targetProduct.id,
          name: targetProduct.name,
          price: getVariantPrice(targetProduct, size, color),
          quantity: requestedQty,
          imagePath: targetProduct.imagePath || '',
          size: size || '',
          color: color || ''
        });
      }

      await saveGuestCart(guestSessionId, items);
      cartCount = items.reduce((sum, item) => sum + item.quantity, 0);
      isGuest = true;
      console.log("✅ Added to guest cart:", items.length, "items");
    }

    broadcastRefresh({
      action: "cart_added",
      productId: productId,
      cartCount: cartCount
    });

    return res.json({
      success: true,
      message: isGuest ? "Added to guest cart" : "Added to cart",
      cartCount: cartCount,
      isGuest: isGuest
    });
  } catch (err) {
    console.error("Cart add error:", err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
});

app.post("/api/cart/remove", async (req, res) => {
  const { productId, size = '', color = '', removeAll = false } = req.body;
  let cartCount = 0;

  try {
    // Helper to find index matching product ID and variants (size & color)
    const findItemIndex = (items) => {
      let idx = items.findIndex(item =>
        item.id === productId &&
        (item.size || '') === (size || '') &&
        (item.color || '') === (color || '')
      );
      // Fallback to product ID matching if exact variant not found
      if (idx === -1) {
        idx = items.findIndex(item => item.id === productId);
      }
      return idx;
    };

    if (req.session.user) {
      if (!req.session.cart) {
        req.session.cart = [];
      }

      const itemIndex = findItemIndex(req.session.cart);
      if (itemIndex !== -1) {
        // If removeAll is true (delete button clicked), delete the whole row!
        // Otherwise decrement by 1 (minus button clicked)
        if (removeAll || req.session.cart[itemIndex].quantity <= 1) {
          req.session.cart.splice(itemIndex, 1);
        } else {
          req.session.cart[itemIndex].quantity -= 1;
        }
      }

      await saveUserCart(req.session.user.id, req.session.cart);
      await createOrUpdateActiveOrder(req.session.user, req.session.cart);
      cartCount = req.session.cart.reduce((sum, item) => sum + item.quantity, 0);
    } else {
      const guestSessionId = req.guestSessionId;
      const guestCart = await getGuestCart(guestSessionId);
      if (!guestCart || !guestCart.items) {
        return res.json({ success: false, message: "Cart is empty" });
      }

      const itemIndex = findItemIndex(guestCart.items);
      if (itemIndex !== -1) {
        // If removeAll is true (delete button clicked), delete the whole row!
        // Otherwise decrement by 1 (minus button clicked)
        if (removeAll || guestCart.items[itemIndex].quantity <= 1) {
          guestCart.items.splice(itemIndex, 1);
        } else {
          guestCart.items[itemIndex].quantity -= 1;
        }
        await saveGuestCart(guestSessionId, guestCart.items);
        cartCount = guestCart.items.reduce((sum, item) => sum + item.quantity, 0);
      } else {
        return res.json({ success: false, message: "Product not found" });
      }
    }

    broadcastRefresh({
      action: "cart_removed",
      productId: productId,
      cartCount: cartCount
    });

    return res.json({
      success: true,
      message: removeAll ? "Item completely removed from cart" : "Cart updated",
      cartCount: cartCount
    });
  } catch (err) {
    console.error("Cart remove error:", err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
});

app.get("/api/cart/view", async (req, res) => {
  let items = [];
  let total = 0;

  try {
    if (req.session.user) {
      const userCart = req.session.cart || [];
      items = userCart;
      total = userCart.reduce((sum, item) => sum + (item.price || 0) * (item.quantity || 0), 0);
    } else {
      const guestCart = await getGuestCart(req.guestSessionId);
      if (guestCart) {
        items = guestCart.items;
        total = guestCart.items.reduce((sum, item) => sum + (item.price || 0) * (item.quantity || 0), 0);
      }
    }

    res.json({
      success: true,
      items: items,
      total: total,
      count: items.reduce((sum, item) => sum + item.quantity, 0)
    });
  } catch (err) {
    console.error("Cart view error:", err);
    res.status(500).json({ success: false, message: "Server error" });
  }
});

// ---------- CHECKOUT (Guest and Member) ----------
app.post("/api/cart/checkout", async (req, res) => {
  console.log("🛒 API Checkout called");

  // Mandatory fields for everyone: Customer Name, Phone, and Delivery Address
  const customerName = (req.body.customerName || (req.session.user && req.session.user.profile?.name) || "").trim();
  const customerPhone = (req.body.customerPhone || (req.session.user && req.session.user.profile?.phone) || "").trim();
  const customerAddress = (req.body.customerAddress || (req.session.user && req.session.user.profile?.address) || "").trim();
  const customerEmail = (req.body.customerEmail || (req.session.user && (req.session.user.profile?.email || req.session.user.username)) || "").trim() || (customerPhone ? `${customerPhone}@guest.packbang.com` : "guest@packbang.com");

  // Validate mandatory fields: Name, Phone, and Address are strictly required for everyone!
  if (!customerName || !customerPhone || !customerAddress) {
    const missing = [];
    if (!customerName) missing.push("Customer Name");
    if (!customerPhone) missing.push("Phone");
    if (!customerAddress) missing.push("Delivery Address");
    console.log("❌ Missing mandatory checkout fields:", missing.join(", "));
    return res.status(400).json({
      success: false,
      message: `Fill the required fields: ${missing.join(", ")}`
    });
  }

  // Determine items to order (either direct single-product order or cart items)
  let userCart = [];

  if (req.body.directOrder && req.body.directOrder.productId) {
    const { productId, quantity = 1, size = '', color = '' } = req.body.directOrder;
    const targetProduct = await getProductById(productId);
    if (!targetProduct) {
      return res.status(404).json({ success: false, message: "Product not found" });
    }
    const qty = parseInt(quantity) || 1;
    userCart = [{
      id: targetProduct.id,
      name: targetProduct.name,
      price: getVariantPrice(targetProduct, size, color),
      quantity: qty,
      imagePath: targetProduct.imagePath || '/uploads/default.jpg',
      size: size || '',
      color: color || ''
    }];
  } else {
    if (req.session.user) {
      userCart = req.session.cart || [];
    } else {
      const guestCart = await getGuestCart(req.guestSessionId);
      userCart = (guestCart && guestCart.items && guestCart.items.length > 0)
        ? guestCart.items
        : (req.session.cart || []);
    }
  }

  console.log("📦 Cart items:", userCart.length);

  if (userCart.length === 0) {
    console.log("❌ Cart is empty");
    return res.status(400).json({
      success: false,
      message: "Your cart is empty. Please select a product to order."
    });
  }

  try {
    const totalAmount = userCart.reduce(
      (sum, item) => sum + (item.price || 0) * (item.quantity || 0), 0
    );

    // Stock check and deduct (per size+color variant when the product has them)
    for (let item of userCart) {
      const product = await Product.findOne({ id: item.id });
      if (product) {
        if (product.variants && product.variants.length > 0) {
          const variant = product.variants.find(v =>
            (v.size || '') === (item.size || '') && (v.color || '') === (item.color || '')
          );

          if (!variant) {
            return res.status(400).json({
              success: false,
              message: `${product.name}: selected size/color (${item.size || '-'} / ${item.color || '-'}) is not available.`
            });
          }

          const newVariantStock = variant.stock - item.quantity;
          if (newVariantStock < 0) {
            return res.status(400).json({
              success: false,
              message: `Insufficient stock for ${product.name} (${item.color || '-'} / ${item.size || '-'}). Available: ${variant.stock}`
            });
          }

          variant.stock = newVariantStock;
          product.stock = totalStockFromVariants(product.variants);
          product.stockStatus = computeStockStatus(product.stock);
        } else {
          const newStock = product.stock - item.quantity;
          if (newStock < 0) {
            return res.status(400).json({
              success: false,
              message: `Insufficient stock for ${product.name}. Available: ${product.stock}`
            });
          }

          product.stock = newStock;
          product.stockStatus = computeStockStatus(newStock);
        }

        await product.save();
        console.log(`📦 Stock updated: ${product.name} → ${product.stock}`);
      }
    }

    // Save session data
    req.session.lastCustomerName = customerName;
    req.session.lastCustomerEmail = customerEmail;
    req.session.lastCustomerPhone = customerPhone;
    req.session.lastCustomerAddress = customerAddress;
    req.session.lastTotalAmount = totalAmount.toFixed(2);

    const now = new Date();
    let lastSaleId = null;
    const salesDocs = [];

    userCart.forEach((item) => {
      const newSaleId = "SALE-" + Date.now() + "-" + Math.floor(Math.random() * 1000);
      lastSaleId = newSaleId;

      salesDocs.push({
        saleId: newSaleId,
        customerName: customerName,
        customerEmail: customerEmail,
        customerPhone: customerPhone,
        customerAddress: customerAddress,
        productName: item.name || 'Product',
        price: parseFloat(item.price || 0),
        quantity: parseInt(item.quantity || 1),
        totalAmount: parseFloat(((item.price || 0) * (item.quantity || 1)).toFixed(2)),
        imagePath: item.imagePath || '/uploads/default.jpg',
        saleDate: now,
        status: 'Pending',
        statusHistory: [{
          status: 'Pending',
          updatedBy: customerName,
          updatedByRole: 'customer',
          timestamp: now
        }],
        lastUpdatedBy: customerName,
        lastUpdatedByRole: 'customer',
        lastUpdatedAt: now,
        products: userCart.map(p => ({
          productId: p.id || 'N/A',
          name: p.name || 'Product',
          price: p.price || 0,
          quantity: p.quantity || 1,
          total: (p.price || 0) * (p.quantity || 1),
          size: p.size || '',
          color: p.color || ''
        }))
      });
    });

    await Sale.insertMany(salesDocs);
    console.log("✅ Sales saved:", salesDocs.length);

    req.session.lastSaleId = lastSaleId;
    req.session.cart = [];

    if (req.session.user) {
      await saveUserCart(req.session.user.id, []);
    } else if (req.guestSessionId) {
      await deleteGuestCart(req.guestSessionId);
    }

    await Sale.deleteMany({
      isActiveCart: true,
      customerEmail: customerEmail
    });

    req.session.save((err) => {
      if (err) {
        console.error("❌ Session save error:", err);
        return res.status(500).json({
          success: false,
          message: "Failed to save session. Please try again."
        });
      }

      console.log("✅ Checkout successful!");
      console.log("📦 Sale ID:", lastSaleId);
      console.log("👤 Customer:", customerName);
      console.log("💰 Total:", totalAmount.toFixed(2));

      return res.json({
        success: true,
        message: "Order completed successfully!",
        redirect: "/checkout-success",
        saleId: lastSaleId
      });
    });

  } catch (error) {
    console.error("❌ Checkout Error:", error);
    return res.status(500).json({
      success: false,
      message: "Server error occurred during checkout: " + error.message
    });
  }
});

// ---------- PROFILE APIs ----------
app.post("/api/profile/update", requireAuth, async (req, res) => {
  const { name, email, phone, address } = req.body;

  try {
    const user = await User.findOne({ id: req.session.user.id });
    if (!user) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    if (!user.profile) {
      user.profile = {};
    }

    if (name) user.profile.name = name;
    if (email) user.profile.email = email;
    if (phone) user.profile.phone = phone;
    if (address) user.profile.address = address;

    await user.save();
    req.session.user.profile = user.profile;

    res.json({
      success: true,
      message: "Profile updated successfully",
      profile: user.profile
    });
  } catch (err) {
    console.error("Profile update error:", err);
    res.status(500).json({ success: false, message: "Server error" });
  }
});

app.get("/profile", requireAuth, async (req, res) => {
  try {
    const user = await User.findOne({ id: req.session.user.id });
    res.render("profile", {
      user: req.session.user,
      profile: user?.profile || {}
    });
  } catch (err) {
    console.error("Profile error:", err);
    res.status(500).send("Internal server error");
  }
});

app.post("/api/profile/password", requireAuth, async (req, res) => {
  const { currentPassword, newPassword } = req.body;

  try {
    const user = await User.findOne({ id: req.session.user.id });
    if (!user) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    if (!(await verifyPasswordAndUpgrade(user, currentPassword))) {
      return res.status(400).json({ success: false, message: "Current password is incorrect" });
    }

    if (!newPassword || newPassword.length < 6 || Buffer.byteLength(newPassword, "utf8") > 72) {
      return res.status(400).json({ success: false, message: "Password must be at least 6 characters and no more than 72 UTF-8 bytes" });
    }

    if (req.session.user.username === 'superadmin' || req.session.user.profile?.isSuperAdmin === true) {
      user.profile.passwordChanged = true;
    }

    user.password = await hashPassword(newPassword);
    await user.save();

    res.json({
      success: true,
      message: "Password updated successfully"
    });
  } catch (err) {
    console.error("Password update error:", err);
    res.status(500).json({ success: false, message: "Server error" });
  }
});

// ---------- PROFILE AVATAR (CLOUDINARY) ----------
app.post("/api/profile/avatar", requireAuth, avatarUpload.single('avatar'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ success: false, message: "No image uploaded" });
  }

  try {
    const user = await User.findOne({ id: req.session.user.id });
    if (!user) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    if (!user.profile) {
      user.profile = {};
    }

    user.profile.avatar = req.file.path;
    await user.save();
    req.session.user.profile.avatar = user.profile.avatar;

    res.json({
      success: true,
      message: "Profile picture updated",
      avatar: user.profile.avatar
    });
  } catch (err) {
    console.error("Avatar update error:", err);
    res.status(500).json({ success: false, message: "Server error" });
  }
});

// ---------- SUPER ADMIN ROUTES ----------
app.get("/superadmin/dashboard", requireSuperAdmin, async (req, res) => {
  try {
    const users = await User.find({}, { role: 1, username: 1 });
    const products = await Product.find({});
    const sales = await Sale.find({});

    const stats = {
      totalUsers: users.length,
      totalProducts: products.length,
      totalOrders: sales.length,
      totalRevenue: sales.reduce((sum, sale) => sum + (sale.totalAmount || 0), 0),
      adminCount: users.filter(u => u.role === 'admin' && u.username !== 'superadmin').length,
      cashierCount: users.filter(u => u.role === 'authorized_cashier').length,
      userCount: users.filter(u => u.role === 'user').length,
      pendingOrders: sales.filter(s => (s.status || 'Pending') === 'Pending').length
    };

    res.render("superadmin-dashboard", {
      user: req.session.user,
      stats: stats,
      requirePasswordChange: !req.session.user.profile?.passwordChanged
    });
  } catch (err) {
    console.error("Superadmin dashboard error:", err);
    res.status(500).send("Internal server error");
  }
});

app.get("/superadmin/admins", requireSuperAdmin, async (req, res) => {
  try {
    const users = await User.find({}, { password: 0 });
    const admins = users.filter(u => u.role === 'admin' && u.username !== 'superadmin');
    res.render("superadmin-admins", {
      user: req.session.user,
      admins: admins,
      requirePasswordChange: false
    });
  } catch (err) {
    console.error("Superadmin admins error:", err);
    res.status(500).send("Internal server error");
  }
});

app.post("/superadmin/admin/create", requireSuperAdmin, async (req, res) => {
  const { username, password, email, name } = req.body;

  try {
    const existing = await User.findOne({
      username: { $regex: new RegExp(`^${username.trim()}$`, "i") }
    });

    if (existing) {
      return res.status(400).json({ success: false, message: "Username already exists" });
    }

    const reservedUsernames = ['admin', 'superadmin'];
    if (reservedUsernames.includes(username.trim().toLowerCase())) {
      return res.status(400).json({ success: false, message: "This username is reserved." });
    }
    const newAdmin = new User({
      id: "USR-ADMIN-" + Date.now(),
      username: username.trim(),
      password: await hashPassword(password),
      role: "admin",
      profile: {
        name: name || username.trim(),
        email: email || `${username}@bagnest.com`,
        isSuperAdmin: false,
        createdBy: req.session.user.username,
        createdAt: new Date()
      }
    });

    await newAdmin.save();

    const safeAdmin = newAdmin.toObject();
    delete safeAdmin.password;

    res.json({
      success: true,
      message: "Admin created successfully",
      user: safeAdmin
    });
  } catch (err) {
    console.error("Admin create error:", err);
    res.status(500).json({ success: false, message: "Server error" });
  }
});

app.post("/superadmin/admin/delete", requireSuperAdmin, async (req, res) => {
  const { userId } = req.body;

  try {
    if (userId === req.session.user.id) {
      return res.status(400).json({ success: false, message: "Cannot delete yourself" });
    }

    const user = await User.findOne({ id: userId });
    if (!user) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    if (user.username === 'superadmin') {
      return res.status(400).json({ success: false, message: "Cannot delete Super Admin" });
    }

    await User.deleteOne({ id: userId });

    res.json({ success: true, message: "Admin deleted successfully" });
  } catch (err) {
    console.error("Admin delete error:", err);
    res.status(500).json({ success: false, message: "Server error" });
  }
});

// ---------- ADMIN ROUTES ----------
app.get("/admin/users", requireAdmin, async (req, res) => {
  try {
    const users = await User.find({}, { password: 0 });
    const safeUsers = users.map(u => {
      const { password, ...safeUser } = u.toObject();
      return safeUser;
    });
    res.render("admin-users", {
      user: req.session.user,
      users: safeUsers
    });
  } catch (err) {
    console.error("Admin users error:", err);
    res.status(500).send("Internal server error");
  }
});

// ---------- UPDATE USER ROLE (Admin Only) ----------
app.post("/api/user/role", requireAdmin, async (req, res) => {
  const { userId, role } = req.body;

  try {
    const user = await User.findOne({ id: userId });
    if (!user) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    if (user.username === 'superadmin' || user.profile?.isSuperAdmin === true) {
      return res.status(403).json({ success: false, message: "❌ Cannot change Super Admin role!" });
    }

    const isSuperAdmin = req.session.user.username === 'superadmin' ||
                         req.session.user.profile?.isSuperAdmin === true;

    if (role === 'admin' && !isSuperAdmin) {
      return res.status(403).json({
        success: false,
        message: "❌ Only Super Admin can create new Admins!"
      });
    }

    // ✅ এখানে 'seller' যোগ করুন
    const validRoles = ['user', 'authorized_cashier', 'seller', 'admin'];
    if (!validRoles.includes(role)) {
      return res.status(400).json({ success: false, message: "Invalid role" });
    }

    user.role = role;
    await user.save();

    res.json({
      success: true,
      message: `✅ User role updated to ${role}`
    });
  } catch (err) {
    console.error("Role update error:", err);
    res.status(500).json({ success: false, message: "Server error" });
  }
});

app.post("/api/user/delete", requireAdmin, async (req, res) => {
  const { userId } = req.body;

  try {
    if (userId === req.session.user.id) {
      return res.status(400).json({ success: false, message: "Cannot delete yourself" });
    }

    const user = await User.findOne({ id: userId });
    if (!user) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    if (user.username === 'superadmin' || user.profile?.isSuperAdmin === true) {
      return res.status(403).json({ success: false, message: "❌ Cannot delete Super Admin!" });
    }

    await User.deleteOne({ id: userId });

    res.json({
      success: true,
      message: "✅ User deleted successfully"
    });
  } catch (err) {
    console.error("User delete error:", err);
    res.status(500).json({ success: false, message: "Server error" });
  }
});

// ---------- ADMIN INVENTORY ----------
app.get("/admin/inventory", requireAdmin, async (req, res) => {
  try {
    const products = await Product.find({});
    const sales = await Sale.find({});

    const categories = await Category.find().sort({ order: 1 });

    res.render("admin-inventory", {
      products: products,
      sales: sales,
      categories: categories,
    });
  } catch (err) {
    console.error("Inventory error:", err);
    res.status(500).send("Internal server error");
  }
});
// ----------- ADMIN CATEGORIES ----------
app.get("/admin/categories", requireAdmin, (req, res) => {
    res.render("admin-categories", { user: req.session.user, isGuest: false });
});

// ---------- PRODUCT CREATE (MULTIPLE IMAGES + VARIANTS) ----------
app.post("/product/create", requireAdmin, uploadMultiple, async (req, res) => {
  const {
    newProductName,
    newProductPrice,
    newProductStock,
    colors,
    sizes,
    originalPrice,
    variantsData,
    category // Category reference
  } = req.body;

  try {
    let mainImage = '/uploads/default.jpg';
    let allImages = [];

    if (req.files && req.files.length > 0) {
      mainImage = req.files[0].path;
      allImages = req.files.map(file => file.path);
    }

    const colorArray = colors ? colors.split(',').map(c => c.trim()).filter(c => c) : [];
    const sizeArray = sizes ? sizes.split(',').map(s => s.trim()).filter(s => s) : [];

    // Per size+color stock grid sent from the admin form (JSON string).
    // Falls back to the single "Stock Quantity" field when no grid was built
    // (e.g. product has no colors/sizes at all).
    let variantArray = [];
    if (variantsData) {
      try {
        const parsed = JSON.parse(variantsData);
        if (Array.isArray(parsed)) {
          variantArray = parsed.map(v => ({
            color: String(v.color || '').trim(),
            size: String(v.size || '').trim(),
            stock: Math.max(0, parseInt(v.stock) || 0),
            price: Math.max(0, parseFloat(v.price) || 0),
            originalPrice: Math.max(0, parseFloat(v.originalPrice) || 0)
          }));
        }
      } catch (e) {
        console.error("variantsData parse error:", e);
      }
    }

    const computedTotal = totalStockFromVariants(variantArray);
    const stock = computedTotal !== null ? computedTotal : (parseInt(newProductStock) || 0);

    const newProduct = new Product({
      id: "PROD-" + Date.now(),
      name: newProductName,
      price: parseFloat(newProductPrice),
      originalPrice: originalPrice ? parseFloat(originalPrice) : null,
      stock: stock,
      stockStatus: computeStockStatus(stock),
      imagePath: mainImage,
      images: allImages,
      colors: colorArray,
      sizes: sizeArray,
      variants: variantArray,
      category: category || 'General' // 🔥 নতুন অংশ: category যুক্ত করা হয়েছে
    });

    await newProduct.save();
    broadcastRefresh({ action: "product_created", product: newProduct });
    res.redirect("/admin/inventory");
  } catch (err) {
    console.error("Product create error:", err);
    res.status(500).send("Inventory execution engine write database fault.");
  }
});

// ---------- PRODUCT UPDATE (MULTIPLE IMAGES + VARIANTS) ----------
app.post("/product/update", requireAdmin, uploadMultiple, async (req, res) => {
  const {
    productId,
    updateProductName,
    updateProductPrice,
    updateProductStock,
    updateColors,
    updateSizes,
    updateOriginalPrice,
    variantsData,
    updateCategory // 🔥 নতুন অংশ: এডিট ফর্ম থেকে category আপডেট নেওয়া
  } = req.body;

  try {
    let variantArray = [];
    if (variantsData) {
      try {
        const parsed = JSON.parse(variantsData);
        if (Array.isArray(parsed)) {
          variantArray = parsed.map(v => ({
            color: String(v.color || '').trim(),
            size: String(v.size || '').trim(),
            stock: Math.max(0, parseInt(v.stock) || 0),
            price: Math.max(0, parseFloat(v.price) || 0),
            originalPrice: Math.max(0, parseFloat(v.originalPrice) || 0)
          }));
        }
      } catch (e) {
        console.error("variantsData parse error:", e);
      }
    }

    const computedTotal = totalStockFromVariants(variantArray);
    const stock = computedTotal !== null ? computedTotal : (parseInt(updateProductStock) || 0);

    const updateFields = {
      name: updateProductName,
      price: parseFloat(updateProductPrice),
      originalPrice: updateOriginalPrice ? parseFloat(updateOriginalPrice) : null,
      stock: stock,
      stockStatus: computeStockStatus(stock),
      colors: updateColors ? updateColors.split(',').map(c => c.trim()).filter(c => c) : [],
      sizes: updateSizes ? updateSizes.split(',').map(s => s.trim()).filter(s => s) : [],
      variants: variantArray,
      category: updateCategory || 'General' // 🔥 নতুন অংশ: category আপডেট যুক্ত করা হয়েছে
    };

    if (req.files && req.files.length > 0) {
      updateFields.imagePath = req.files[0].path;
      updateFields.images = req.files.map(file => file.path);
    }

    const updatedProduct = await Product.findOneAndUpdate(
      { id: productId },
      updateFields,
      { new: true }
    );

    if (updatedProduct && req.session && req.session.cart) {
      req.session.cart = req.session.cart.map((item) => {
        if (item.id === productId) {
          return {
            ...item,
            name: updateProductName,
            price: parseFloat(updateProductPrice),
            imagePath: req.files && req.files.length > 0 ? req.files[0].path : item.imagePath,
          };
        }
        return item;
      });
      if (req.session.user) {
        await saveUserCart(req.session.user.id, req.session.cart);
      }
    }

    broadcastRefresh({ action: "product_updated", productId: productId });
    res.redirect("/admin/inventory");
  } catch (err) {
    console.error("Product update error:", err);
    res.status(500).send("Product update operations encountered errors.");
  }
});

// ---------- GET PRODUCT BY ID (for update modal) ----------
app.get("/api/product/:productId", requireAdmin, async (req, res) => {
    try {
        const product = await Product.findOne({ id: req.params.productId });
        if (!product) {
            return res.status(404).json({ success: false, message: "Product not found" });
        }
        res.json({
            success: true,
            id: product.id,
            name: product.name,
            price: product.price,
            stock: product.stock,
            originalPrice: product.originalPrice,
            imagePath: product.imagePath,
            images: product.images || [],
            colors: product.colors || [],
            sizes: product.sizes || [],
            category: product.category || '' // 🔥 নতুন অংশ: ক্যাটাগরি ID রিসপন্সে পাঠানো হচ্ছে
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// ---------- PRODUCT DELETE (অপরিবর্তিত) ----------
app.post("/product/delete", requireAdmin, async (req, res) => {
  const { productId } = req.body;

  try {
    const targetProduct = await Product.findOne({ id: productId });

    if (!targetProduct) {
      return res.send(`
        <script>
          alert("Error: Product record could not be located.");
          window.location.href = "/admin/inventory";
        </script>
      `);
    }

    const hasBeenSold = await Sale.exists({
      productName: { $regex: new RegExp(`^${targetProduct.name.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&')}$`, "i") }
    });

    if (hasBeenSold) {
      const safeProductName = targetProduct.name.replace(/'/g, "\\'");
      return res.send(`
        <script>
          alert("Access Denied:\\n\\nThe item '${safeProductName}' cannot be deleted because it is linked to active sales transaction logs.");
          window.location.href = "/admin/inventory";
        </script>
      `);
    }

    await Product.deleteOne({ id: productId });

    if (req.session && req.session.cart) {
      req.session.cart = req.session.cart.filter((item) => item.id !== productId);
      if (req.session.user) {
        await saveUserCart(req.session.user.id, req.session.cart);
      }
    }

    broadcastRefresh({ action: "product_deleted", productId: productId });
    res.redirect("/admin/inventory");
  } catch (err) {
    console.error("Product delete error:", err);
    res.redirect("/admin/inventory");
  }
});

// ---------- SALES REPORT (Admins see platform-wide, Sellers see own sales) ----------
app.get("/sales", requireSellerOrAdmin, async (req, res) => {
  try {
    const user = req.session.user;
    const isSuperAdmin = user.username === 'superadmin' || user.profile?.isSuperAdmin === true;
    const isAdmin = user.role === 'admin' || user.username?.toLowerCase() === 'admin' || isSuperAdmin;
    const isSeller = user.role === 'seller';

    let regularSalesQuery = {
      saleId: { $regex: /^SALE-/ },
      isActiveCart: { $ne: true }
    };
    let customOrdersQuery = {
      status: { $nin: ['rejected', 'cancelled'] }
    };

    if (isSeller && !isAdmin) {
      const sellerIdStr = user._id ? user._id.toString() : (user.id || '');
      const sellerPhoneStr = user.phone || user.username || '';

      const sellerProducts = await Product.find({
        $or: [
          { sellerId: sellerIdStr },
          { sellerPhone: sellerPhoneStr }
        ]
      }).select('id name price');
      const sellerProductIds = sellerProducts.map(p => p.id);

      regularSalesQuery.$or = [
        { 'products.productId': { $in: sellerProductIds } },
        { sellerId: sellerIdStr }
      ];

      customOrdersQuery.$or = [
        { assignedSellerId: sellerIdStr },
        { 'bids.sellerId': sellerIdStr }
      ];
    }

    const [regularSales, customOrders] = await Promise.all([
      Sale.find(regularSalesQuery).sort({ saleDate: -1 }),
      CustomOrder.find(customOrdersQuery).sort({ createdAt: -1 })
    ]);

    const unifiedSales = [];

    regularSales.forEach(s => {
      unifiedSales.push({
        saleId: s.saleId,
        type: 'regular',
        typeLabel: 'Regular Sale',
        customerName: s.customerName || 'Retail Customer',
        sellerName: s.sellerName || 'Direct Store',
        productName: (s.products && s.products.length > 0)
          ? s.products.map(p => `${p.quantity || 1}x ${p.name || 'Packaging'}`).join(', ')
          : (s.productName || 'Packaging Item'),
        imagePath: s.imagePath || (s.products && s.products[0]?.imagePath) || '/uploads/default.jpg',
        price: s.price || (s.totalAmount && s.quantity ? s.totalAmount / s.quantity : 0),
        quantity: s.quantity || (s.products ? s.products.reduce((acc, p) => acc + (p.quantity || 1), 0) : 1),
        totalAmount: s.totalAmount || 0,
        saleDate: s.saleDate || s.createdAt || new Date(),
        status: s.status || 'Pending'
      });
    });

    customOrders.forEach(co => {
      const coAmount = co.agreedPrice || co.budget || 0;
      unifiedSales.push({
        saleId: co.id,
        type: 'custom',
        typeLabel: 'Custom Order',
        customerName: co.customerName || 'Corporate Client',
        sellerName: co.assignedSellerName || (co.assignedSellerId ? 'Assigned Factory' : 'Open for Bids'),
        productName: co.title || 'Custom Packaging Order',
        imagePath: (co.images && co.images.length > 0) ? co.images[0] : '/uploads/default.jpg',
        price: co.quantity ? (coAmount / co.quantity) : coAmount,
        quantity: co.quantity || 1,
        totalAmount: coAmount,
        saleDate: co.createdAt || new Date(),
        status: co.status === 'completed' ? 'Delivered' : (co.status === 'in_progress' || co.status === 'manufacturing' ? 'Processing' : (co.status === 'assigned' ? 'Processing' : 'Pending'))
      });
    });

    unifiedSales.sort((a, b) => new Date(b.saleDate) - new Date(a.saleDate));

    const totalRevenue = unifiedSales.reduce((sum, s) => sum + (s.totalAmount || 0), 0);
    const regularRevenue = unifiedSales.filter(s => s.type === 'regular').reduce((sum, s) => sum + (s.totalAmount || 0), 0);
    const customRevenue = unifiedSales.filter(s => s.type === 'custom').reduce((sum, s) => sum + (s.totalAmount || 0), 0);
    const regularCount = unifiedSales.filter(s => s.type === 'regular').length;
    const customCount = unifiedSales.filter(s => s.type === 'custom').length;

    res.render("sales-log", {
      user: user,
      isAdmin: isAdmin,
      isSeller: isSeller && !isAdmin,
      sales: unifiedSales,
      totalRevenue: totalRevenue.toFixed(2),
      regularRevenue: regularRevenue.toFixed(2),
      customRevenue: customRevenue.toFixed(2),
      regularCount: regularCount,
      customCount: customCount,
      totalCount: unifiedSales.length
    });
  } catch (err) {
    console.error("Sales report error:", err);
    res.status(500).send("Could not retrieve sales report.");
  }
});

// Alias: navbar links for seller sales report
app.get("/seller/sales", requireSellerOrAdmin, (req, res) => {
  res.redirect("/sales");
});
app.get("/seller/sales-report", requireSellerOrAdmin, (req, res) => {
  res.redirect("/sales");
});



// ---------- ADMIN ORDERS ----------
app.get("/admin/orders", requireAdmin, async (req, res) => {
  try {
    const realOrders = await Sale.find({
      saleId: { $regex: /^SALE-/ },
      isActiveCart: { $ne: true }
    }).sort({ saleDate: -1 });

    const activeCarts = await Sale.find({
      saleId: { $regex: /^ACTIVE-/ },
      isActiveCart: true
    }).sort({ saleDate: -1 });

    const pendingCount = realOrders.filter(o => (o.status || 'Pending') === 'Pending').length;
    const processingCount = realOrders.filter(o => o.status === 'Processing').length;
    const shippedCount = realOrders.filter(o => o.status === 'Shipped').length;
    const deliveredCount = realOrders.filter(o => o.status === 'Delivered').length;
    const cancelledCount = realOrders.filter(o => o.status === 'Cancelled').length;

    res.render("admin-orders", {
      user: req.session.user,
      orders: realOrders,
      activeCarts: activeCarts,
      pendingCount: pendingCount,
      processingCount: processingCount,
      shippedCount: shippedCount,
      deliveredCount: deliveredCount,
      cancelledCount: cancelledCount,
      totalOrders: realOrders.length
    });
  } catch (err) {
    console.error("Admin orders error:", err);
    res.status(500).send("Internal server error");
  }
});

app.post("/api/order/status", requireAdmin, async (req, res) => {
    const { saleId, status } = req.body;

    try {
        const updatedBy = req.session.user.username;
        const updatedByRole = req.session.user.role || 'user';

        const sale = await Sale.findOne({ saleId: saleId });
        if (!sale) {
            return res.status(404).json({ success: false, message: "Order not found" });
        }


        const formattedStatus = status.charAt(0).toUpperCase() + status.slice(1).toLowerCase();

        const oldStatus = sale.status || 'Pending';
        sale.status = formattedStatus;

        if (!sale.statusHistory) {
            sale.statusHistory = [];
        }
        sale.statusHistory.push({
            status: formattedStatus,
            updatedBy: updatedBy,
            updatedByRole: updatedByRole,
            timestamp: new Date(),
            fromStatus: oldStatus
        });

        sale.lastUpdatedBy = updatedBy;
        sale.lastUpdatedByRole = updatedByRole;
        sale.lastUpdatedAt = new Date();

        await sale.save();

        broadcastRefresh({ action: "order_updated", saleId: saleId, status: formattedStatus });

        res.json({
            success: true,
            message: `Order status updated to ${formattedStatus}`,
            status: formattedStatus,
            updatedBy: updatedBy,
            updatedByRole: updatedByRole,
            timestamp: new Date()
        });
    } catch (err) {
        console.error("Order status update error:", err);

        res.status(500).json({ success: false, message: err.message || "Server error" });
    }
});

app.post("/api/order/send-courier", requireAdmin, async (req, res) => {
  // ১. এখানে 'phone' এবং 'address' যুক্ত করা হয়েছে, যা পপ-আপ ফর্ম থেকে আসবে
  const { saleId, codAmount, phone, address } = req.body;

  try {
    const sale = await Sale.findOne({ saleId: saleId });
    if (!sale) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }

    if (sale.courier && sale.courier.consignmentId) {
      return res.status(400).json({
        success: false,
        message: `This order was already sent to courier (Consignment ID: ${sale.courier.consignmentId})`
      });
    }

    const itemsDescription = (sale.products && sale.products.length > 0)
      ? sale.products.map(p => `${p.name}${p.size ? ' (Size: ' + p.size + ')' : ''}${p.color ? ' (Color: ' + p.color + ')' : ''} x${p.quantity}`).join(', ')
      : sale.productName;

    const cod = (codAmount !== undefined && codAmount !== null && codAmount !== '')
      ? parseFloat(codAmount) || 0
      : sale.totalAmount;

    const response = await steadfast.createOrder({
      invoice: sale.saleId,
      recipient_name: sale.customerName,
      // ২. এখানে পপ-আপ থেকে আসা এডিট করা phone এবং address বসানো হয়েছে
      recipient_phone: phone || sale.customerPhone || '01000000000',
      recipient_address: address || sale.customerAddress || 'Address not provided',
      cod_amount: cod,
      item_description: itemsDescription
    });

    const consignment = response.consignment || {};

    sale.courier = {
      provider: 'steadfast',
      consignmentId: consignment.consignment_id || '',
      trackingCode: consignment.tracking_code || '',
      status: consignment.status || 'in_review',
      sentAt: new Date()
    };
    await sale.save();

    broadcastRefresh({ action: "order_sent_to_courier", saleId: saleId });

    res.json({
      success: true,
      message: "Order sent to Steadfast successfully",
      consignmentId: sale.courier.consignmentId,
      trackingCode: sale.courier.trackingCode,
      trackingUrl: sale.courier.trackingCode ? steadfast.getTrackingUrl(sale.courier.trackingCode) : null
    });
  } catch (err) {
    console.error("Steadfast send error:", err.message);
    res.status(500).json({
      success: false,
      message: err.response?.message || err.message || "Failed to send order to Steadfast"
    });
  }
});

// Check (or refresh) delivery status for an order already sent to Steadfast
app.get("/api/order/courier-status/:saleId", requireAdmin, async (req, res) => {
  try {
    const sale = await Sale.findOne({ saleId: req.params.saleId });
    if (!sale || !sale.courier || !sale.courier.consignmentId) {
      return res.status(404).json({ success: false, message: "This order hasn't been sent to courier yet" });
    }

    const response = await steadfast.statusByConsignmentId(sale.courier.consignmentId);
    const newStatus = response.delivery_status || response.status || sale.courier.status;

    sale.courier.status = newStatus;
    await sale.save();

    res.json({ success: true, status: newStatus });
  } catch (err) {
    console.error("❌ Steadfast full error object:", err.response || err);
    res.status(500).json({
      success: false,
      message: err.response?.data?.message || err.message || "Failed to send order to Steadfast"
    });
  }
});




app.get("/admin/stock-report", requireAdmin, async (req, res) => {
  try {
    const products = await Product.find({ isActive: true }).sort({ name: 1 });

    const totalProducts = products.length;
    const totalStock = products.reduce((sum, p) => sum + (p.stock || 0), 0);
    const lowStockItems = products.filter(p => p.stock > 0 && p.stock <= 5);
    const outOfStockItems = products.filter(p => p.stock <= 0);
    const inStockItems = products.filter(p => p.stock > 5);

    res.render("admin-stock-report", {
      user: req.session.user,
      products: products,
      stats: {
        totalProducts: totalProducts,
        totalStock: totalStock,
        lowStockItems: lowStockItems.length,
        outOfStockItems: outOfStockItems.length,
        inStockItems: inStockItems.length
      },
      lowStockItems: lowStockItems,
      outOfStockItems: outOfStockItems
    });
  } catch (err) {
    console.error("Stock report error:", err);
    res.status(500).send("Internal server error");
  }
});

// ---------- CHECKOUT SUCCESS (Guest and Member) ----------
app.get("/checkout-success", (req, res) => {
  const saleId = req.session.lastSaleId || null;

  res.render("checkout-success", {
    customerName: req.session.lastCustomerName || 'Valued Customer',
    customerEmail: req.session.lastCustomerEmail || 'Not provided',
    customerPhone: req.session.lastCustomerPhone || 'Not provided',
    customerAddress: req.session.lastCustomerAddress || 'Walk-in Counter Sale',
    totalAmount: req.session.lastTotalAmount || '0.00',
    saleId: saleId,
    user: req.session.user || null,
    isGuest: !req.session.user
  });
});

// ---------- PACKING SLIP ----------
app.get("/packing-slip/:saleId", requireAuth, async (req, res) => {
  try {
    const { saleId } = req.params;
    const order = await Sale.findOne({ saleId: saleId });

    if (!order) {
      return res.status(404).send("Order not found");
    }

    const isAdmin = req.session.user.role === 'admin' ||
                    req.session.user.username.toLowerCase() === 'admin' ||
                    req.session.user.isSuperAdmin === true;
    const isCashier = req.session.user.role === 'authorized_cashier';
    const isOwner = order.customerEmail === req.session.user.profile?.email;

    if (!isAdmin && !isCashier && !isOwner) {
      return res.status(403).send("Access Denied");
    }

    let qrImage = null;
    try {
      const qrData = JSON.stringify({
        saleId: order.saleId,
        customerName: order.customerName,
        totalAmount: order.totalAmount,
        status: order.status || 'Pending',
        url: `http://localhost:${PORT}/scan-order/${order.saleId}`
      });

      qrImage = await QRCode.toDataURL(qrData, {
        width: 200,
        margin: 1,
        color: {
          dark: '#1a202c',
          light: '#ffffff'
        }
      });
    } catch (qrError) {
      console.error("QR Generation Error:", qrError);
    }

    const slipData = {
      saleId: order.saleId,
      customerName: order.customerName || 'Valued Customer',
      customerEmail: order.customerEmail || 'N/A',
      customerPhone: order.customerPhone || 'N/A',
      customerAddress: order.customerAddress || 'Walk-in Counter Sale',
      productName: order.productName || 'Product',
      price: order.price || 0,
      quantity: order.quantity || 1,
      totalAmount: order.totalAmount || 0,
      status: order.status || 'Pending',
      saleDate: order.saleDate || new Date(),
      orderDate: order.saleDate ? new Date(order.saleDate).toLocaleDateString('en-BD', {
        day: '2-digit',
        month: 'long',
        year: 'numeric'
      }) : new Date().toLocaleDateString('en-BD'),
      orderTime: order.saleDate ? new Date(order.saleDate).toLocaleTimeString('en-BD', {
        hour: '2-digit',
        minute: '2-digit'
      }) : new Date().toLocaleTimeString('en-BD', {
        hour: '2-digit',
        minute: '2-digit'
      }),
      products: order.products || []
    };

    res.render("packing-slip", {
      user: req.session.user,
      order: slipData,
      qrImage: qrImage,
      isAdmin: isAdmin || isCashier
    });

  } catch (error) {
    console.error("Packing Slip Error:", error);
    res.status(500).send("Error generating packing slip");
  }
});

// Fallback route for /track-order
app.get("/track-order", requireAuth, (req, res) => {
  const isSuperAdmin = req.session.user.username === 'superadmin' || req.session.user.profile?.isSuperAdmin === true;
  const isAdmin = req.session.user.role === 'admin' || req.session.user.username?.toLowerCase() === 'admin';
  if (isAdmin || isSuperAdmin) {
    return res.redirect("/admin/orders");
  }
  return res.redirect("/my-orders");
});

// ---------- TRACK ORDER ----------
app.get("/track-order/:saleId", requireAuth, async (req, res) => {
  try {
    const { saleId } = req.params;
    const order = await Sale.findOne({ saleId: saleId });

    if (!order) {
      return res.status(404).send("Order not found");
    }

    const isSuperAdmin = req.session.user.username === 'superadmin' ||
                         req.session.user.profile?.isSuperAdmin === true;
    const isAdmin = req.session.user.role === 'admin' ||
                    req.session.user.username.toLowerCase() === 'admin';
    const isOwner = order.customerEmail === req.session.user.profile?.email ||
                    order.customerName?.toLowerCase() === req.session.user.username?.toLowerCase();

    if (!isSuperAdmin && !isAdmin && !isOwner) {
      return res.status(403).send("Access Denied: You can only track your own orders.");
    }

    const statusSteps = {
      'pending': { step: 1, label: 'Order Placed', icon: 'fa-clock', color: '#f39c12' },
      'processing': { step: 2, label: 'Processing', icon: 'fa-spinner', color: '#3182ce' },
      'shipped': { step: 3, label: 'Shipped', icon: 'fa-truck', color: '#27ae60' },
      'delivered': { step: 4, label: 'Delivered', icon: 'fa-check-circle', color: '#27ae60' },
      'cancelled': { step: 0, label: 'Cancelled', icon: 'fa-times-circle', color: '#e53e3e' }
    };

    const currentStatus = order.status || 'pending';
    const stepInfo = statusSteps[currentStatus.toLowerCase()] || statusSteps['pending'];

    res.render("track-order", {
      user: req.session.user,
      order: order,
      currentStatus: currentStatus,
      stepInfo: stepInfo,
      statusSteps: statusSteps,
      isAdmin: isAdmin || isSuperAdmin
    });
  } catch (err) {
    console.error("Track order error:", err);
    res.status(500).send("Internal server error");
  }
});

// ---------- ORDER QR ----------
app.get("/order/qr/:saleId", requireAuth, async (req, res) => {
  try {
    const { saleId } = req.params;
    const order = await Sale.findOne({ saleId: saleId });

    if (!order) {
      return res.status(404).send("Order not found");
    }

    const isSuperAdmin = req.session.user.username === 'superadmin' ||
                         req.session.user.profile?.isSuperAdmin === true;
    const isAdmin = req.session.user.role === 'admin' ||
                    req.session.user.username.toLowerCase() === 'admin';
    const isOwner = order.customerEmail === req.session.user.profile?.email ||
                    order.customerName?.toLowerCase() === req.session.user.username?.toLowerCase();

    if (!isSuperAdmin && !isAdmin && !isOwner) {
      return res.status(403).send("Access Denied");
    }

    const qrData = JSON.stringify({
      saleId: order.saleId,
      customerName: order.customerName,
      totalAmount: order.totalAmount,
      status: order.status || 'Pending',
      url: `http://localhost:${PORT}/scan-order/${order.saleId}`
    });

    const qrImage = await QRCode.toDataURL(qrData, {
      width: 300,
      margin: 2,
      color: {
        dark: '#1a202c',
        light: '#ffffff'
      }
    });

    res.render("order-qr", {
      user: req.session.user,
      order: order,
      qrImage: qrImage
    });

  } catch (error) {
    console.error("QR Code Error:", error);
    res.status(500).send("Error generating QR code");
  }
});

// ---------- SCAN ORDER ----------
app.get("/scan-order/:saleId", requireAuth, async (req, res) => {
  try {
    const { saleId } = req.params;
    const order = await Sale.findOne({ saleId: saleId });

    if (!order) {
      return res.status(404).send("Order not found");
    }

    const isSuperAdmin = req.session.user.username === 'superadmin' ||
                         req.session.user.profile?.isSuperAdmin === true;
    const isAdmin = req.session.user.role === 'admin' ||
                    req.session.user.username.toLowerCase() === 'admin';
    const isCashier = req.session.user.role === 'authorized_cashier';
    const isOwner = order.customerEmail === req.session.user.profile?.email ||
                    order.customerName?.toLowerCase() === req.session.user.username?.toLowerCase();

    if (!isSuperAdmin && !isAdmin && !isCashier && !isOwner) {
      return res.status(403).send("Access Denied");
    }

    const currentStatus = order.status || 'Pending';
    let possibleActions = [];

    if (isSuperAdmin || isAdmin) {
      if (currentStatus === 'Pending') possibleActions.push('processing');
      if (currentStatus === 'Processing') possibleActions.push('shipped');
      if (currentStatus === 'Shipped') possibleActions.push('delivered');
      if (currentStatus !== 'Delivered' && currentStatus !== 'Cancelled') {
        possibleActions.push('cancelled');
      }
    } else if (isCashier) {
      if (currentStatus === 'Pending') possibleActions.push('processing');
    }

    res.render("scan-order", {
      user: req.session.user,
      order: order,
      currentStatus: currentStatus,
      possibleActions: possibleActions,
      isAdmin: isSuperAdmin || isAdmin,
      isCashier: isCashier
    });
  } catch (err) {
    console.error("Scan order error:", err);
    res.status(500).send("Internal server error");
  }
});

app.post("/api/order/scan-update", requireAuth, async (req, res) => {
  const { saleId, status } = req.body;

  try {
    const user = req.session.user;
    const isSuperAdmin = user.username === 'superadmin' || user.profile?.isSuperAdmin === true;
    const isAdmin = user.role === 'admin' || user.username.toLowerCase() === 'admin';
    const isCashier = user.role === 'authorized_cashier';

    const sale = await Sale.findOne({ saleId: saleId });
    if (!sale) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }

    const currentStatus = sale.status || 'Pending';

    if (isCashier && status !== 'processing') {
      return res.status(403).json({
        success: false,
        message: "Cashier can only update to 'Processing'"
      });
    }

    if (!isSuperAdmin && !isAdmin && !isCashier) {
      return res.status(403).json({
        success: false,
        message: "You don't have permission to update this order"
      });
    }

    sale.status = status;

    if (!sale.statusHistory) {
      sale.statusHistory = [];
    }
    sale.statusHistory.push({
      status: status,
      updatedBy: user.username,
      updatedByRole: user.role || 'user',
      timestamp: new Date(),
      fromStatus: currentStatus,
      via: 'QR Scan'
    });

    sale.lastUpdatedBy = user.username;
    sale.lastUpdatedByRole = user.role || 'user';
    sale.lastUpdatedAt = new Date();

    await sale.save();

    broadcastRefresh({
      action: "order_updated",
      saleId: saleId,
      status: status,
      via: 'QR Scan'
    });

    res.json({
      success: true,
      message: `Order updated to ${status} via QR Scan`,
      status: status
    });
  } catch (err) {
    console.error("Scan update error:", err);
    res.status(500).json({ success: false, message: "Server error" });
  }
});


// WEBSOCKET

wss.on("connection", (socket, req) => {
  console.log("✅ New WebSocket client connected");

  const clientId = uuidv4();
  wsClients.set(clientId, socket);

  socket.send(JSON.stringify({
    type: "CONNECTED",
    clientId: clientId,
    message: "Connected to BAGNEST WebSocket Server",
    timestamp: new Date().toISOString()
  }));

  const pingInterval = setInterval(() => {
    if (socket.readyState === 1) {
      socket.send(JSON.stringify({ type: "PING" }));
    }
  }, 30000);

  socket.on("message", (rawData) => {
    try {
      const data = JSON.parse(rawData);

      if (data.type === "PONG") {
        return;
      }

      if (data.type === "CHAT_MSG") {
        wss.clients.forEach((client) => {
          if (client.readyState === 1 && client !== socket) {
            client.send(
              JSON.stringify({
                type: "CHAT_MSG",
                sender: data.sender || "Anonymous",
                message: data.message,
                timestamp: new Date().toLocaleTimeString([], {
                  hour: "2-digit",
                  minute: "2-digit",
                }),
              }),
            );
          }
        });
      }
    } catch (err) {
      console.error("WebSocket message error:", err.message);
    }
  });

  socket.on("close", () => {
    console.log("❌ WebSocket client disconnected:", clientId);
    clearInterval(pingInterval);
    wsClients.delete(clientId);
  });

  socket.on("error", (error) => {
    console.error("WebSocket error:", error.message);
    clearInterval(pingInterval);
    wsClients.delete(clientId);
  });
});



// SERVER START

// ==========================================
// TRADER & REVIEWS APIS WITH ANTI-DISINTERMEDIATION FILTER
// Strictly blocks personal phone numbers, emails, and off-platform contact
// ==========================================

// 1. Get Trader Profile & Review Stats (No contact details exposed)
app.get('/api/trader/:sellerId/profile', async (req, res) => {
    try {
        const { sellerId } = req.params;
        const sellerName = req.query.name || '';
        const stats = await getTraderStats(sellerId, sellerName);
        res.json({ success: true, trader: stats });
    } catch (err) {
        console.error('Trader profile error:', err);
        res.status(500).json({ success: false, message: 'Failed to load trader profile' });
    }
});

// 2. Submit Product Review & Comment (Admin or Seller Product)
app.post('/api/products/:productId/reviews', async (req, res) => {
    try {
        const { productId } = req.params;
        const { rating, comment, guestName } = req.body;

        const numRating = Number(rating);
        if (!numRating || numRating < 1 || numRating > 5) {
            return res.status(400).json({ success: false, message: 'Please provide a valid rating between 1 and 5 stars.' });
        }

        if (!comment || !comment.trim()) {
            return res.status(400).json({ success: false, message: 'Review comment cannot be empty.' });
        }

        // Strictly enforce anti-disintermediation contract & contact filter
        const validation = validateDisintermediation(comment);
        if (!validation.allowed) {
            return res.status(400).json({
                success: false,
                message: validation.reason || 'Sharing phone numbers, email addresses, or external contact details is strictly prohibited.'
            });
        }

        const product = await Product.findOne({ id: productId });
        if (!product) {
            return res.status(404).json({ success: false, message: 'Product not found.' });
        }

        const user = req.session.user;
        const userId = user ? user.id : ('GUEST-' + (req.ip || 'anon').replace(/[^a-zA-Z0-9]/g, '').slice(-8));
        const userName = user ? (user.profile?.name || user.username || 'Verified Customer') : (guestName || 'Customer');

        const newReview = new Review({
            id: 'REV-PRD-' + Date.now() + '-' + Math.floor(Math.random() * 1000),
            reviewType: 'product',
            productId: product.id,
            productName: product.name,
            sellerId: product.sellerId || 'admin',
            sellerName: product.sellerName || 'PackBang Direct',
            userId: userId,
            userName: userName,
            rating: numRating,
            comment: comment.trim(),
            isVerifiedPurchase: !!user
        });

        await newReview.save();

        // Update product review count and average rating
        const allProductReviews = await Review.find({ productId: product.id, status: 'approved' });
        product.reviews = allProductReviews.length;
        const avg = allProductReviews.reduce((sum, r) => sum + r.rating, 0) / allProductReviews.length;
        product.rating = Number(avg.toFixed(1));
        await product.save();

        res.json({
            success: true,
            message: 'Thank you! Your review has been posted successfully.',
            review: {
                id: newReview.id,
                userName: maskCustomerName(userName),
                rating: newReview.rating,
                comment: newReview.comment,
                createdAt: newReview.createdAt
            },
            productReviewsCount: product.reviews,
            productRating: product.rating
        });
    } catch (err) {
        console.error('Submit review error:', err);
        res.status(500).json({ success: false, message: err.message || 'Failed to submit review' });
    }
});

// 3. Get Product Reviews
app.get('/api/products/:productId/reviews', async (req, res) => {
    try {
        const { productId } = req.params;
        const reviews = await Review.find({ productId, status: 'approved' }).sort({ createdAt: -1 });
        const masked = reviews.map(r => ({
            id: r.id,
            userName: maskCustomerName(r.userName),
            rating: r.rating,
            comment: r.comment,
            isVerifiedPurchase: r.isVerifiedPurchase,
            createdAt: r.createdAt
        }));
        res.json({ success: true, reviews: masked });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// 4. Submit Custom Order Supplier Rating & Review
app.post('/api/custom-order/:orderId/rate', async (req, res) => {
    try {
        const { orderId } = req.params;
        const { rating, comment } = req.body;

        const user = req.session.user;
        if (!user) {
            return res.status(401).json({ success: false, message: 'Please log in to submit a rating.' });
        }

        const order = await CustomOrder.findOne({ id: orderId });
        if (!order) {
            return res.status(404).json({ success: false, message: 'Custom order not found.' });
        }

        const isOwner = order.customerId === user.id;
        const isAdmin = user.role === 'admin' || user.role === 'superadmin' || user.isSuperAdmin;
        if (!isOwner && !isAdmin) {
            return res.status(403).json({ success: false, message: 'Only the customer who placed this order can submit a rating.' });
        }

        const isEligible = order.customerConfirmedReceived || order.status === 'received' || order.status === 'completed' || order.status === 'seller_completed';
        if (!isEligible) {
            return res.status(400).json({ success: false, message: 'You can rate your supplier after the order is completed or delivery is confirmed.' });
        }

        const numRating = Number(rating);
        if (!numRating || numRating < 1 || numRating > 5) {
            return res.status(400).json({ success: false, message: 'Please provide a valid rating between 1 and 5 stars.' });
        }

        if (!comment || !comment.trim()) {
            return res.status(400).json({ success: false, message: 'Feedback comment cannot be empty.' });
        }

        // Strictly enforce anti-disintermediation contract & contact filter
        const validation = validateDisintermediation(comment);
        if (!validation.allowed) {
            return res.status(400).json({
                success: false,
                message: validation.reason || 'Sharing phone numbers, email addresses, or external contact details is strictly prohibited.'
            });
        }

        order.rating = numRating;
        order.ratingComment = comment.trim();
        order.ratedAt = new Date();
        await order.save();

        const newReview = new Review({
            id: 'REV-CO-' + Date.now() + '-' + Math.floor(Math.random() * 1000),
            reviewType: 'custom_order',
            customOrderId: order.id,
            customOrderTitle: order.title,
            sellerId: order.assignedSellerId || 'admin',
            sellerName: order.assignedSellerName || 'Verified Packaging Supplier',
            userId: user.id,
            userName: user.profile?.name || user.username || 'Verified Customer',
            rating: numRating,
            comment: comment.trim(),
            isVerifiedPurchase: true
        });

        await newReview.save();

        res.json({
            success: true,
            message: 'Thank you! Your supplier rating and feedback have been recorded.',
            rating: order.rating,
            ratingComment: order.ratingComment,
            ratedAt: order.ratedAt
        });
    } catch (err) {
        console.error('Custom order rate error:', err);
        res.status(500).json({ success: false, message: err.message || 'Failed to submit rating' });
    }
});


async function startServer() {
    try {
        await mongoose.connect(MONGODB_URI, {
            serverSelectionTimeoutMS: 10000,
            socketTimeoutMS: 45000,
        });

        console.log('✅ MongoDB connected successfully');

        await ensureSuperAdmin();

        server.listen(PORT, () => {
            console.log('BAGNEST online at http://localhost:' + PORT);
        });
    } catch (error) {
        console.error('❌ Application startup failed:', error);
        process.exit(1);
    }
}

startServer();
