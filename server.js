import express from 'express';
import { createClient } from '@supabase/supabase-js';
import metascraper from 'metascraper';
import metascraperImage from 'metascraper-image';
import metascraperTitle from 'metascraper-title';
import metascraperDescription from 'metascraper-description';
import metascraperLogo from 'metascraper-logo';
import metascraperUrl from 'metascraper-url';
import metascraperAmazon from 'metascraper-amazon';
import got from 'got';
import cors from 'cors';
import dotenv from 'dotenv';

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3001;

// Middleware
app.use(cors());
app.use(express.json());

// Initialize Supabase client for auth verification
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_ANON_KEY,
);

// Initialize metascraper with plugins
const scraper = metascraper([
  metascraperAmazon(),
  metascraperImage(),
  metascraperTitle(),
  metascraperDescription(),
  metascraperLogo(),
  metascraperUrl(),
]);

// Browser-like headers to avoid 403 errors
const getBrowserHeaders = (url) => {
  const parsedUrl = new URL(url);
  return {
    'User-Agent':
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    Accept:
      'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7',
    'Accept-Language': 'en-US,en;q=0.9',
    'Accept-Encoding': 'gzip, deflate, br',
    'Accept-Charset': 'ISO-8859-1,utf-8;q=0.7,*;q=0.7',
    Connection: 'keep-alive',
    'Upgrade-Insecure-Requests': '1',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'none',
    'Sec-Fetch-User': '?1',
    'Cache-Control': 'max-age=0',
    Referer: `${parsedUrl.protocol}//${parsedUrl.host}/`,
    DNT: '1',
  };
};

// Retry configuration
const retryConfig = {
  limit: 3,
  methods: ['GET'],
  statusCodes: [403, 429, 500, 502, 503, 504],
  errorCodes: ['ETIMEDOUT', 'ECONNRESET', 'EADDRINUSE'],
  calculateDelay: ({ attemptCount, retryOptions }) => {
    // Exponential backoff: 1s, 2s, 4s
    return Math.min(1000 * Math.pow(2, attemptCount - 1), 4000);
  },
};

// Helper function to check if an image URL is likely a product image (not a logo)
function isProductImage(url) {
  if (!url) {
    return false;
  }
  const lowerUrl = url.toLowerCase();

  // Filter out common logo/icon patterns and placeholder images
  const logoPatterns = [
    'prime',
    'logo',
    'icon',
    'badge',
    'sprites',
    'nav',
    'header',
    'footer',
    'social',
    'share',
    'rating',
    'star',
    'checkmark',
    'arrow',
    'button',
    'grey-pixel',
    'pixel.gif',
    'spacer',
    'transparent',
    'blank',
    'placeholder',
    '1x1',
  ];

  // Check if URL contains logo patterns
  for (const pattern of logoPatterns) {
    if (lowerUrl.includes(pattern)) {
      return false;
    }
  }

  // Product images typically have these patterns
  const productPatterns = [
    'images-i',
    'images-na',
    'images-amazon',
    'm.media-amazon',
    'ecx.images-amazon',
  ];

  // Check if URL matches product image patterns
  for (const pattern of productPatterns) {
    if (lowerUrl.includes(pattern)) {
      return true;
    }
  }

  // If it's an Amazon CDN image and not obviously a logo, consider it
  if (
    lowerUrl.includes('amazon') &&
    (lowerUrl.includes('.jpg') ||
      lowerUrl.includes('.png') ||
      lowerUrl.includes('.webp'))
  ) {
    return true;
  }

  return false;
}

// Helper function to extract Amazon product images from HTML
function extractAmazonImage(html, url) {
  try {
    // Check if this is an Amazon URL
    const parsedUrl = new URL(url);
    if (!parsedUrl.hostname.includes('amazon.')) {
      return null;
    }

    const candidateImages = [];

    // Method 1: Try to find image in data-a-dynamic-image attribute (most reliable)
    const dynamicImageMatch = html.match(
      /data-a-dynamic-image=["']([^"']+)["']/,
    );
    if (dynamicImageMatch) {
      try {
        const imageDataStr = dynamicImageMatch[1]
          .replace(/&quot;/g, '"')
          .replace(/&amp;/g, '&')
          .replace(/&#39;/g, "'");
        const imageData = JSON.parse(imageDataStr);
        if (imageData && typeof imageData === 'object') {
          // Get all image URLs and find the largest one (usually highest quality)
          const imageUrls = Object.keys(imageData);
          // Sort by dimensions if available, or by URL length (larger URLs often mean higher quality)
          const sortedImages = imageUrls
            .filter((img) => {
              // Filter out placeholder images
              const lowerImg = img.toLowerCase();
              if (
                lowerImg.includes('grey-pixel') ||
                lowerImg.includes('pixel.gif') ||
                lowerImg.includes('spacer') ||
                lowerImg.includes('1x1')
              ) {
                return false;
              }
              return isProductImage(img);
            })
            .sort((a, b) => {
              // Try to extract dimensions from the data
              const dimsA = imageData[a] || [];
              const dimsB = imageData[b] || [];
              const areaA = dimsA[0] * dimsA[1] || 0;
              const areaB = dimsB[0] * dimsB[1] || 0;
              return areaB - areaA; // Sort descending by area
            });

          if (sortedImages.length > 0) {
            candidateImages.push(sortedImages[0]);
          }
        }
      } catch (e) {
        // Continue to next method
      }
    }

    // Method 2: Try to find #landingImage (main product image)
    const landingImageMatches = html.matchAll(
      /id=["']landingImage["'][^>]*(?:src|data-old-src|data-src)=["']([^"']+)["']/gi,
    );
    for (const match of landingImageMatches) {
      if (match[1] && isProductImage(match[1])) {
        candidateImages.push(match[1]);
      }
    }

    // Method 3: Look for images in the main image container (avoid logo areas)
    const mainImageContainerMatch = html.match(
      /<div[^>]*(?:id|class)=["'][^"']*(?:main-image|imageBlock|imgTagWrapper)[^"']*["'][^>]*>([\s\S]{0,5000})<\/div>/i,
    );
    if (mainImageContainerMatch) {
      const containerHtml = mainImageContainerMatch[1];
      const imgMatches = containerHtml.matchAll(
        /<img[^>]*(?:src|data-old-src|data-src|data-lazy)=["']([^"']+)["'][^>]*>/gi,
      );
      for (const match of imgMatches) {
        const imgUrl = match[1];

        // Filter out placeholder/spacer images
        const lowerImg = imgUrl.toLowerCase();
        if (
          lowerImg.includes('grey-pixel') ||
          lowerImg.includes('pixel.gif') ||
          lowerImg.includes('spacer') ||
          lowerImg.includes('1x1') ||
          lowerImg.includes('transparent') ||
          lowerImg.includes('blank')
        ) {
          continue;
        }

        if (imgUrl && isProductImage(imgUrl)) {
          candidateImages.push(imgUrl);
        }
      }
    }

    // Method 4: Try to find image in JSON-LD structured data (Product schema)
    const jsonLdMatches = html.matchAll(
      /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi,
    );
    for (const match of jsonLdMatches) {
      try {
        const jsonLd = JSON.parse(match[1]);
        // Look for Product type specifically
        if (
          jsonLd['@type'] === 'Product' ||
          jsonLd['@type'] === 'http://schema.org/Product'
        ) {
          if (jsonLd.image) {
            const images = Array.isArray(jsonLd.image)
              ? jsonLd.image
              : [jsonLd.image];
            for (const img of images) {
              if (isProductImage(img)) {
                candidateImages.push(img);
              }
            }
          }
        }
        // Also check @graph
        if (jsonLd['@graph']) {
          for (const item of jsonLd['@graph']) {
            if (item['@type'] === 'Product' && item.image) {
              const images = Array.isArray(item.image)
                ? item.image
                : [item.image];
              for (const img of images) {
                if (isProductImage(img)) {
                  candidateImages.push(img);
                }
              }
            }
          }
        }
      } catch (e) {
        // Continue
      }
    }

    // Method 5: Look for product image in embedded product data
    const productDataMatches = html.matchAll(
      /["']images["']\s*:\s*({[^}]+})/gi,
    );
    for (const match of productDataMatches) {
      try {
        const imageData = JSON.parse(match[1]);
        if (imageData.primary && imageData.primary.large) {
          if (isProductImage(imageData.primary.large)) {
            candidateImages.push(imageData.primary.large);
          }
        }
        if (imageData.variants) {
          for (const variant of imageData.variants) {
            if (variant.large && isProductImage(variant.large)) {
              candidateImages.push(variant.large);
            }
          }
        }
      } catch (e) {
        // Continue
      }
    }

    // Method 6: Look for images with specific Amazon product image classes/IDs
    const productImageSelectors = [
      /<img[^>]*class=["'][^"']*(?:a-dynamic-image|main-image|product-image)[^"']*["'][^>]*src=["']([^"']+)["']/gi,
      /<img[^>]*id=["'](?:landingImage|main-image)[^"']*["'][^>]*src=["']([^"']+)["']/gi,
    ];

    for (const selector of productImageSelectors) {
      const matches = html.matchAll(selector);
      for (const match of matches) {
        if (match[1] && isProductImage(match[1])) {
          candidateImages.push(match[1]);
        }
      }
    }

    // Return the best product image found (prioritize actual product images over placeholders)
    if (candidateImages.length > 0) {
      // Remove duplicates
      const uniqueImages = [...new Set(candidateImages)];

      // Filter out placeholder/spacer images and prioritize real product images
      const realProductImages = uniqueImages.filter((img) => {
        const lowerImg = img.toLowerCase();
        // Filter out common placeholder patterns
        return (
          !lowerImg.includes('grey-pixel') &&
          !lowerImg.includes('pixel.gif') &&
          !lowerImg.includes('spacer') &&
          !lowerImg.includes('1x1') &&
          !lowerImg.includes('transparent') &&
          !lowerImg.includes('blank')
        );
      });

      // If we have real product images, use those; otherwise fall back to all candidates
      const imagesToUse =
        realProductImages.length > 0 ? realProductImages : uniqueImages;

      // Prioritize images with higher quality indicators in URL
      // Images with larger dimensions in filename or specific quality markers
      const sortedImages = imagesToUse.sort((a, b) => {
        const aLower = a.toLowerCase();
        const bLower = b.toLowerCase();

        // Prefer images with dimension indicators (larger numbers = higher quality)
        const aDims = aLower.match(/(\d{3,4})x(\d{3,4})/);
        const bDims = bLower.match(/(\d{3,4})x(\d{3,4})/);

        if (aDims && bDims) {
          const aArea = parseInt(aDims[1]) * parseInt(aDims[2]);
          const bArea = parseInt(bDims[1]) * parseInt(bDims[2]);
          return bArea - aArea; // Sort descending
        }

        // Prefer images without "SY300" (smaller size indicator)
        if (aLower.includes('_sy300_') && !bLower.includes('_sy300_')) {
          return 1;
        }
        if (!aLower.includes('_sy300_') && bLower.includes('_sy300_')) {
          return -1;
        }

        // Prefer .jpg/.webp over .gif
        if (aLower.endsWith('.gif') && !bLower.endsWith('.gif')) {
          return 1;
        }
        if (!aLower.endsWith('.gif') && bLower.endsWith('.gif')) {
          return -1;
        }

        return 0;
      });

      return sortedImages[0];
    }

    return null;
  } catch (error) {
    console.error('[extractAmazonImage] Error extracting Amazon image:', error);
    return null;
  }
}

// Auth middleware
async function validateSupabaseToken(req, res, next) {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({
      success: false,
      error: 'No authorization token provided',
    });
  }

  const token = authHeader.replace('Bearer ', '');

  try {
    const {
      data: { user },
      error,
    } = await supabase.auth.getUser(token);

    if (error || !user) {
      return res.status(401).json({
        success: false,
        error: 'Invalid or expired token',
      });
    }

    req.user = user;
    next();
  } catch (error) {
    return res.status(401).json({
      success: false,
      error: 'Authentication failed',
    });
  }
}

// Health check endpoint (no auth required)
app.get('/health', (req, res) => {
  res.json({
    success: true,
    message: 'Scraper service is running',
    timestamp: new Date().toISOString(),
  });
});

// Main scraping endpoint
app.post('/api/scrape', validateSupabaseToken, async (req, res) => {
  try {
    const { url } = req.body;

    // Validate URL
    if (!url) {
      return res.status(400).json({
        success: false,
        error: 'URL is required',
      });
    }

    // Normalize URL - add protocol if missing
    let normalizedUrl = url.trim();
    if (!normalizedUrl.match(/^https?:\/\//i)) {
      // If URL doesn't start with http:// or https://, prepend https://
      normalizedUrl = `https://${normalizedUrl}`;
    }

    // Basic URL validation
    let validUrl;
    try {
      validUrl = new URL(normalizedUrl);
    } catch (error) {
      return res.status(400).json({
        success: false,
        error: 'Invalid URL format',
      });
    }

    // Fetch and scrape the URL
    const { body: html, url: finalUrl } = await got(normalizedUrl, {
      timeout: {
        request: 15000, // 15 second timeout
      },
      headers: getBrowserHeaders(normalizedUrl),
      retry: retryConfig,
      followRedirect: true,
      maxRedirects: 5,
      http2: true, // Use HTTP/2 if available
    });

    const metadata = await scraper({ html, url: finalUrl });

    // For Amazon URLs, prioritize custom extraction to get actual product images
    let image = metadata.image;
    if (finalUrl.includes('amazon.')) {
      // Always try custom Amazon extraction first for Amazon URLs
      const amazonImage = extractAmazonImage(html, finalUrl);
      if (amazonImage) {
        image = amazonImage;
      } else if (image && !isProductImage(image)) {
        // If custom extraction failed but metascraper found something,
        // check if it's actually a product image (not a logo)
        image = null;
      }
    } else if (!image) {
      // For non-Amazon URLs, use metascraper result as-is
      image = metadata.image;
    }

    // Return scraped data
    res.json({
      success: true,
      data: {
        url: finalUrl,
        title: metadata.title || null,
        description: metadata.description || null,
        image: image || null,
        logo: metadata.logo || null,
        scrapedAt: new Date().toISOString(),
      },
    });
  } catch (error) {
    console.error('Scraping error:', error);

    // Handle different types of errors
    if (error.name === 'RequestError') {
      return res.status(500).json({
        success: false,
        error: 'Failed to fetch URL',
        details: 'The URL could not be reached',
      });
    }

    if (error.name === 'TimeoutError') {
      return res.status(500).json({
        success: false,
        error: 'Request timeout',
        details: 'The URL took too long to respond',
      });
    }

    // Handle HTTP errors (403, 429, etc.)
    if (error.response) {
      const statusCode = error.response.statusCode;
      const statusMessage = error.response.statusMessage || 'Unknown error';

      if (statusCode === 403) {
        return res.status(403).json({
          success: false,
          error: 'Access forbidden',
          details:
            'The website blocked the request. This may be due to anti-bot protection.',
          statusCode: 403,
        });
      }

      if (statusCode === 429) {
        return res.status(429).json({
          success: false,
          error: 'Rate limited',
          details: 'Too many requests. Please try again later.',
          statusCode: 429,
        });
      }

      return res.status(statusCode).json({
        success: false,
        error: `HTTP ${statusCode}: ${statusMessage}`,
        details: 'The website returned an error',
        statusCode: statusCode,
      });
    }

    res.status(500).json({
      success: false,
      error: 'Failed to scrape URL',
      details:
        process.env.NODE_ENV === 'development' ? error.message : undefined,
    });
  }
});

// Batch scraping endpoint (optional, for multiple URLs)
app.post('/api/scrape/batch', validateSupabaseToken, async (req, res) => {
  try {
    const { urls } = req.body;

    if (!Array.isArray(urls) || urls.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'URLs array is required',
      });
    }

    if (urls.length > 10) {
      return res.status(400).json({
        success: false,
        error: 'Maximum 10 URLs allowed per batch request',
      });
    }

    // Scrape all URLs in parallel (with small delay to avoid rate limiting)
    const results = await Promise.allSettled(
      urls.map(async (url, index) => {
        // Add small delay between requests to avoid rate limiting
        if (index > 0) {
          await new Promise((resolve) => setTimeout(resolve, 200 * index));
        }

        // Normalize URL - add protocol if missing
        let normalizedUrl = url.trim();
        if (!normalizedUrl.match(/^https?:\/\//i)) {
          normalizedUrl = `https://${normalizedUrl}`;
        }

        const { body: html, url: finalUrl } = await got(normalizedUrl, {
          timeout: { request: 15000 },
          headers: getBrowserHeaders(normalizedUrl),
          retry: retryConfig,
          followRedirect: true,
          maxRedirects: 5,
          http2: true,
        });
        const metadata = await scraper({ html, url: finalUrl });

        // For Amazon URLs, prioritize custom extraction to get actual product images
        let image = metadata.image;
        if (finalUrl.includes('amazon.')) {
          // Always try custom Amazon extraction first for Amazon URLs
          const amazonImage = extractAmazonImage(html, finalUrl);
          if (amazonImage) {
            image = amazonImage;
          } else if (image && !isProductImage(image)) {
            // If custom extraction failed but metascraper found something,
            // check if it's actually a product image (not a logo)
            image = null;
          }
        } else if (!image) {
          // For non-Amazon URLs, use metascraper result as-is
          image = metadata.image;
        }

        return {
          url: finalUrl,
          title: metadata.title || null,
          description: metadata.description || null,
          image: image || null,
          logo: metadata.logo || null,
        };
      }),
    );

    // Format results
    const formattedResults = results.map((result, index) => {
      if (result.status === 'fulfilled') {
        return {
          url: urls[index],
          success: true,
          data: result.value,
          error: null,
        };
      } else {
        const error = result.reason;
        let errorMessage = 'Failed to scrape';
        let statusCode = null;

        if (error.response) {
          statusCode = error.response.statusCode;
          if (statusCode === 403) {
            errorMessage = 'Access forbidden - website blocked the request';
          } else if (statusCode === 429) {
            errorMessage = 'Rate limited - too many requests';
          } else {
            errorMessage = `HTTP ${statusCode}: ${
              error.response.statusMessage || 'Unknown error'
            }`;
          }
        } else if (error.name === 'TimeoutError') {
          errorMessage = 'Request timeout';
        } else if (error.name === 'RequestError') {
          errorMessage = 'Failed to fetch URL';
        } else {
          errorMessage = error.message || 'Unknown error';
        }

        return {
          url: urls[index],
          success: false,
          data: null,
          error: errorMessage,
          statusCode: statusCode,
        };
      }
    });

    res.json({
      success: true,
      results: formattedResults,
    });
  } catch (error) {
    console.error('Batch scraping error:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to process batch scraping request',
    });
  }
});

// Error handling middleware
app.use((err, req, res, next) => {
  console.error('Unhandled error:', err);
  res.status(500).json({
    success: false,
    error: 'Internal server error',
  });
});

// Start server
app.listen(PORT, () => {
  console.log(`🚀 Scraper service running on port ${PORT}`);
  console.log(`Environment: ${process.env.NODE_ENV || 'development'}`);
});
